import 'dart:async';
import 'dart:math' as math;
import 'package:flutter/gestures.dart';
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import '../models/airdesk_models.dart';
import '../services/display_mode_selector.dart';
import '../services/double_tap_snap.dart';
import '../services/engines/cruise_cas_shader.dart';
import '../services/keyboard_remap.dart';
import '../services/native_bridge.dart';
import '../services/storage_service.dart';
import '../services/tablet_layout.dart';
import '../services/webrtc_session_service.dart';
import '../widgets/agent/agent_approval_sheet.dart';
import '../theme/airdesk_theme.dart';
import '../widgets/stage/stage_display_confirm_banner.dart';
import '../widgets/stage/stage_host_display_panel.dart';
import '../widgets/stage/stage_overlays.dart';
import '../widgets/stage/stage_secure_desktop_banner.dart';
import '../widgets/stage/stage_shortcut_bar.dart';
import '../widgets/stage/stage_telemetry_hud.dart';
import '../widgets/stage/stage_video_layer.dart';

class RemoteStagePage extends StatefulWidget {
  final StorageService storage;
  final WebRtcSessionService session;

  const RemoteStagePage({
    super.key,
    required this.storage,
    required this.session,
  });

  @override
  State<RemoteStagePage> createState() => _RemoteStagePageState();
}

class _RemoteStagePageState extends State<RemoteStagePage> with WidgetsBindingObserver {
  final TransformationController _zoomCtrl = TransformationController();
  final _imeCtrl = TextEditingController();

  ScenePreset _preset = ScenePreset.officeClear;
  ViewScaleMode _scaleMode = ViewScaleMode.adaptiveFill;
  double _fillRatio = 1.0;
  InputControlMode _inputMode = InputControlMode.direct;
  String _contentHint = 'auto';
  bool _preferHevc = false;
  bool _pointerCaptureEnabled = false;
  bool _autoSyncClipboard = false;
  String _lastSyncedClip = '';
  bool _showHud = false;
  bool _drawerOpen = false;
  bool _mcpSheetOpen = false;
  bool _showManualDisplayModes = false;
  VoidCallback? _dismissPortraitManualSheet;
  bool _showVkb = false;
  int _drawerTab = 0;
  bool _touchpadSplitLayout = true;
  bool _touchpadLeftHanded = false;
  bool _dragLocked = false;
  bool _showShortcutBar = true;
  bool _shortcutBarExpanded = true;
  List<ShortcutBarItem> _shortcutItems = List<ShortcutBarItem>.from(defaultShortcutBarItems);
  String _streamOrientation = 'landscape';
  bool _orientationPrefLoaded = false;
  KeyRemapMode _keyRemapMode = KeyRemapMode.auto;
  Size? _lastStageSize;
  Size? _lastVideoFrameSize;
  Orientation? _lastOrientation;
  double _kbPanOffsetY = 0.0;
  bool _userOverrodeKbPan = false;

  // Track UI-relevant session fields so 1s ping / 2s diag updates never rebuild the whole stage
  SessionPhase _lastUiPhase = SessionPhase.idle;
  bool _lastUiControlEnabled = false;
  bool _lastUiHostAudioEnabled = false;
  bool _lastUiAudioMuted = true;
  bool _lastUiSecureDesktop = false;
  bool _lastUiElevatedConnected = false;
  int _lastUiDisplayCount = 0;
  String _lastUiActiveDisplayId = '';
  String _lastUiStatusMsg = '';
  PrivacyCurtainState _lastUiPrivacyCurtain = const PrivacyCurtainState();
  HostDisplayModesSnapshot? _lastUiHostDisplayModes;
  HostDisplayModeState _lastUiHostDisplayModeState = const HostDisplayModeState();
  bool _lastUiHostDisplayModesLoading = false;
  EngineMode _lastUiEngineMode = EngineMode.cruise;
  bool _lastUiEngineSwitching = false;
  MachConfig _lastUiMachConfig = const MachConfig();
  int _lastUiHostRefreshHz = 60;
  String? _lastUiMachFallbackNotice;
  int? _lastUiMachTextureId;
  String _lastUiMachPipeline = 'mach_webrtc';
  int _lastUiMachWidth = 0;
  int _lastUiMachHeight = 0;
  bool _machGuardDialogOpen = false;
  bool _busyMcpDialogOpen = false;
  final CruiseCasShaderController _casShaderCtrl = CruiseCasShaderController();
  CruiseCasLevel _lastUiCruiseCasLevel = CruiseCasLevel.off;

  // Floating orb position
  double _orbX = 16;
  double _orbY = 64;

  // Modifiers for virtual keyboard
  final Set<String> _lockedMods = {};

  // Gesture & raw pointer state for zero-delay Direct Touch + Touchpad
  final Set<int> _activePointers = {};
  int? _directPointerId;
  int? _touchpadPointerId;
  Offset? _lastSingleFocal;
  Offset? _downFocal;
  DateTime? _downAt;
  bool _dragSent = false;
  bool _longPressTriggered = false;
  Timer? _longPressTimer;
  int _maxPointerCount = 0;

  // Direct-touch double-click snapping: the second tap of a fast, near pair is
  // pinned to the first tap's exact host pixel, otherwise Windows sees two
  // separate single clicks (and the second one renames a selected desktop icon).
  final DoubleTapSnapper _doubleTapSnap = DoubleTapSnapper();

  // Touchpad local 120Hz zero-latency crosshair feedback
  final ValueNotifier<Offset?> _localCursorNorm = ValueNotifier<Offset?>(null);
  Offset _virtualCursorPos = const Offset(0.5, 0.5);
  Timer? _cursorHideTimer;
  bool _isTouchpadSliding = false;

  DateTime? _lastBackSwipeAt;
  StreamSubscription<String>? _toastSub;
  StreamSubscription<String>? _clipSub;
  StreamSubscription<NativeInputEvent>? _hwSub;
  StreamSubscription<Map<String, dynamic>>? _intentSub;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    NativeBridge.setLowLatencyLocks(true);
    NativeBridge.setCaptureExternalInput(true);
    NativeBridge.mobileAgentSetInAppApprovalHostActive(true);

    widget.session.addListener(_onSessionUpdated);
    widget.session.mobileAgent.addListener(_onMobileAgentChanged);
    widget.session.remoteCursorNorm.addListener(_onRemoteCursorUpdated);
    widget.session.remoteRenderer.addListener(_onRendererValueChanged);
    _lastUiCruiseCasLevel = widget.session.cruiseCasLevel;
    _lastUiMachTextureId = widget.session.machNativeTextureId;
    _lastUiMachPipeline = widget.session.machActivePipeline;
    _lastUiMachWidth = widget.session.machNativeWidth;
    _lastUiMachHeight = widget.session.machNativeHeight;
    if (widget.session.engineMode == EngineMode.cruise &&
        widget.session.cruiseCasLevel != CruiseCasLevel.off) {
      _ensureCasShaderLoaded();
    }
    _toastSub = widget.session.toasts.listen(_showToast);
    _clipSub = widget.session.remoteClipboards.listen((txt) async {
      _lastSyncedClip = txt;
      await Clipboard.setData(ClipboardData(text: txt));
      _showToast(txt.isEmpty ? '电脑剪贴板为空' : '已同步电脑剪贴板到手机 (${txt.length}字)');
    });
    _hwSub = NativeBridge.hardwareInputEvents.listen((evt) {
      if (evt.kind == 'pointer_capture_released') {
        if (!_pointerCaptureSuspendedByEscape) {
          _pointerCaptureSuspendedByEscape = true;
          _showToast('已临时释放鼠标捕获，可点击 MCP / 抽屉（点击画面恢复）');
        }
        return;
      }
      if (!widget.session.controlEnabled) return;
      if (evt.kind == 'k:release_all') {
        widget.session.sendReliable({'t': 'k:release_all', 'reason': 'window_focus_lost'});
      } else if (evt.kind == 'k:down' || evt.kind == 'k:up') {
        if (evt.code != null) {
          final mapped = remapWebKeyCode(
            evt.code!,
            mode: _keyRemapMode,
            remoteHostPlatform: widget.session.remoteHostPlatform,
          );
          widget.session.sendReliable({'t': evt.kind, 'code': mapped});
        }
      } else if (evt.kind == 'm:btn' && evt.button != null && evt.state != null) {
        widget.session.sendReliable({'t': 'm:btn', 'button': evt.button, 'state': evt.state});
      } else if (evt.kind == 'm:rel' && evt.dx != null && evt.dy != null) {
        widget.session.sendPointerFast({'t': 'm:rel', 'dx': evt.dx, 'dy': evt.dy});
      } else if (evt.kind == 'm:whl' && (evt.dy != null || evt.dx != null)) {
        widget.session.sendPointerFast({
          't': 'm:whl',
          if (evt.dx != null) 'dx': evt.dx,
          if (evt.dy != null) 'dy': evt.dy,
        });
      }
    });
    _intentSub = NativeBridge.appIntents.listen((payload) {
      if (payload['kind'] == 'shared_image_png' && payload['bytes'] is Uint8List) {
        widget.session.sendClipboardImagePng(payload['bytes'] as Uint8List);
      }
    });

    _loadPrefs();
  }

  Future<void> _loadPrefs() async {
    final streamOrientation = await widget.storage.getStreamOrientation();
    if (!mounted) return;
    _streamOrientation = streamOrientation;
    _orientationPrefLoaded = true;
    unawaited(NativeBridge.enterStreamFullscreen(orientation: streamOrientation));

    final preset = await widget.storage.getScenePreset();
    final scale = await widget.storage.getViewScaleMode();
    final fillRatio = await widget.storage.getFillRatio();
    final input = await widget.storage.getInputControlMode();
    final hud = await widget.storage.getShowHud();
    final preferHevc = await widget.storage.getPreferHevc();
    final pointerCapture = await widget.storage.getPointerCaptureEnabled();
    final autoClip = await widget.storage.getAutoSyncClipboard();
    final splitLayout = await widget.storage.getTouchpadSplitLayout();
    final leftHanded = await widget.storage.getTouchpadLeftHanded();
    final showShortcut = await widget.storage.getShowShortcutBar();
    final shortcutJson = await widget.storage.getShortcutBarItemsJson();
    final keyRemapRaw = await widget.storage.getKeyRemapMode();
    if (!mounted) return;
    setState(() {
      _preset = preset;
      _scaleMode = scale;
      _fillRatio = fillRatio;
      _inputMode = input;
      _contentHint = preset.contentHint;
      _showHud = hud;
      _preferHevc = preferHevc;
      _pointerCaptureEnabled = pointerCapture;
      _autoSyncClipboard = autoClip;
      _touchpadSplitLayout = splitLayout;
      _touchpadLeftHanded = leftHanded;
      _showShortcutBar = showShortcut;
      _shortcutItems = decodeShortcutItemsJson(shortcutJson);
      _keyRemapMode = KeyRemapMode.fromWire(keyRemapRaw);
    });
    _syncPointerCaptureWithUi();
  }

  int _activeModalDepth = 0;
  bool _pointerCaptureSuspendedByEscape = false;

  Future<T?> _runStageModal<T>(Future<T?> Function() openModal) async {
    _releaseDragLockIfNeeded();
    _releaseLockedMods(notifyUi: false);
    _activeModalDepth += 1;
    // Re-audit #9: Every stage modal/dialog yields in-app approval host & releases Pointer Capture
    // so pending confirm prompts promote to native overlay/notification instead of hiding behind modal barrier.
    NativeBridge.mobileAgentSetInAppApprovalHostActive(false);
    widget.session.mobileAgent.repostCurrentApprovalToNative();
    _syncPointerCaptureWithUi();
    try {
      return await openModal();
    } finally {
      _activeModalDepth = (_activeModalDepth - 1).clamp(0, 99);
      if (mounted) {
        NativeBridge.mobileAgentSetInAppApprovalHostActive(_activeModalDepth == 0);
        _syncPointerCaptureWithUi();
      }
    }
  }

  void _onMobileAgentChanged() {
    if (!mounted) return;
    // P1-11: Automatically release Pointer Capture whenever an approval card is active
    // so tablet external-mouse users can click Allow/Deny immediately.
    _syncPointerCaptureWithUi();
  }

  void _syncPointerCaptureWithUi() {
    final hasApproval = widget.session.mobileAgent.currentApproval != null;
    final active = _pointerCaptureEnabled &&
        !_pointerCaptureSuspendedByEscape &&
        !_drawerOpen &&
        !_mcpSheetOpen &&
        _activeModalDepth == 0 &&
        !_showVkb &&
        !hasApproval &&
        widget.session.controlEnabled;
    NativeBridge.setPointerCapture(active);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.inactive ||
        state == AppLifecycleState.paused ||
        state == AppLifecycleState.hidden) {
      _longPressTimer?.cancel();
      if (_lockedMods.isNotEmpty || _dragLocked) {
        setState(() {
          _lockedMods.clear();
          _dragLocked = false;
        });
      }
      _dragSent = false;
      _activePointers.clear();
      _doubleTapSnap.reset();
      _resetGestureState();
      // P1-12: Release Pointer Capture on inactive as well (split-screen/system shade).
      NativeBridge.setPointerCapture(false);
      // P1-13: Yield in-app approval host and promote any pending approval to native overlay.
      NativeBridge.mobileAgentSetInAppApprovalHostActive(false);
      widget.session.mobileAgent.repostCurrentApprovalToNative();
      if (widget.session.controlEnabled) {
        widget.session.sendReliable({'t': 'k:release_all', 'reason': 'android_background'});
      }
      if (state == AppLifecycleState.paused || state == AppLifecycleState.hidden) {
        if (widget.session.machNativeTextureId != null) {
          unawaited(NativeBridge.machDecoderFlush());
        }
        NativeBridge.setCaptureExternalInput(false);
        NativeBridge.setLowLatencyLocks(false);
      }
      return;
    }
    if (state == AppLifecycleState.resumed) {
      if (_orientationPrefLoaded) {
        NativeBridge.enterStreamFullscreen(orientation: _streamOrientation);
      }
      NativeBridge.setLowLatencyLocks(true);
      NativeBridge.setCaptureExternalInput(true);
      NativeBridge.mobileAgentSetInAppApprovalHostActive(_activeModalDepth == 0 && !_mcpSheetOpen);
      _syncPointerCaptureWithUi();
      if (widget.session.phase == SessionPhase.disconnected) {
        unawaited(widget.session.reconnectSaved());
      } else if (widget.session.phase == SessionPhase.connected) {
        unawaited(widget.session.verifyAliveOnResume());
        if (widget.session.machNativeTextureId != null) {
          widget.session.requestMachPli('android_resume');
        }
      }
      if (_autoSyncClipboard && widget.session.controlEnabled) {
        Clipboard.getData(Clipboard.kTextPlain).then((data) {
          if (!mounted) return;
          final txt = data?.text ?? '';
          if (txt.isNotEmpty && txt != _lastSyncedClip) {
            _lastSyncedClip = txt;
            widget.session.sendReliable({'t': 'clip:push', 'text': txt});
            _showToast('已自动同步手机剪贴板至电脑');
          }
        }).catchError((_) {});
      }
    }
  }

  void _onRemoteCursorUpdated() {
    if (_isTouchpadSliding) return;
    final norm = widget.session.remoteCursorNorm.value;
    if (norm != null) {
      _virtualCursorPos = norm;
    }
  }

  void _onRendererValueChanged() {
    if (!mounted) return;
    final rv = widget.session.remoteRenderer.value;
    if (rv.width <= 0 || rv.height <= 0) return;
    final rotated = (rv.rotation ~/ 90).isOdd;
    final nextSize = Size(
      rotated ? rv.height : rv.width,
      rotated ? rv.width : rv.height,
    );
    final prevSize = _lastVideoFrameSize;
    _lastVideoFrameSize = nextSize;
    if (prevSize != null && prevSize != nextSize) {
      _zoomCtrl.value = Matrix4.identity();
      _doubleTapSnap.reset();
      _kbPanOffsetY = 0.0;
      _userOverrodeKbPan = false;
      setState(() {});
    }
  }

  void _requestHostDisplayModes({bool force = false}) {
    if (!mounted) return;
    if (widget.session.phase != SessionPhase.connected) return;
    if (!force &&
        (widget.session.hostDisplayModes != null ||
            widget.session.hostDisplayModesLoading)) {
      return;
    }
    final mq = MediaQuery.of(context);
    final physW = mq.size.width * mq.devicePixelRatio;
    final physH = mq.size.height * mq.devicePixelRatio;
    final longSide = math.max(physW, physH).round();
    final shortSide = math.min(physW, physH).round();
    widget.session.requestHostDisplayModes(
      viewerWidth: longSide,
      viewerHeight: shortSide,
    );
  }

  void _handleSelectHostDisplayMode(HostDisplayMode mode) {
    final dev = widget.session.hostDisplayModes?.deviceName;
    widget.session.setHostDisplayMode(
      width: mode.width,
      height: mode.height,
      refreshRate: mode.refreshRate,
      deviceName: dev,
    );
    setState(() {
      _showManualDisplayModes = false;
      _drawerOpen = false;
    });
    _syncPointerCaptureWithUi();
  }

  Future<void> _handleOpenManualDisplayModes(GroupedDisplayModes grouped) async {
    if (!widget.session.controlEnabled) return;
    final size = MediaQuery.of(context).size;
    final isPortrait = size.height > size.width;
    if (!isPortrait) {
      setState(() => _showManualDisplayModes = true);
      return;
    }
    final snap = widget.session.hostDisplayModes;
    final currentMode = snap?.current ?? widget.session.hostDisplayModeState.currentMode;
    final currentDevice = snap?.deviceName.isNotEmpty == true
        ? snap!.deviceName
        : widget.session.hostDisplayModeState.deviceName;
    final originalForCurrent =
        widget.session.hostDisplayModeState.originalModeForDevice(currentDevice);
    RemoteDisplayInfo? activeDisp;
    for (final d in widget.session.displays) {
      if (d.id == widget.session.activeDisplayId) {
        activeDisp = d;
        break;
      }
    }
    final touchMode = pickTouchFriendlyMode(
      modes: snap?.modes ?? const [],
      currentMode: currentMode,
      hostScaleFactor: activeDisp?.scaleFactor ?? 1.0,
    );
    final picked = await _runStageModal(
      () => showPortraitDisplayModeSheet(
        context: context,
        grouped: grouped,
        currentMode: currentMode,
        originalMode: originalForCurrent,
        recommendedMode: touchMode,
        onRegisterDismiss: (dismiss) => _dismissPortraitManualSheet = dismiss,
      ),
    );
    _dismissPortraitManualSheet = null;
    if (picked != null && mounted) {
      _handleSelectHostDisplayMode(picked);
    }
  }

  void _onSessionUpdated() {
    if (!mounted) return;
    final s = widget.session;
    if ((s.phase == SessionPhase.disconnected || s.phase == SessionPhase.error) &&
        s.phase != _lastUiPhase) {
      _showToast(s.statusMessage);
    }
    if (s.machTrafficGuardPrompt != null && !_machGuardDialogOpen) {
      _machGuardDialogOpen = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        _showMachTrafficGuardSheet(s.machTrafficGuardPrompt!);
      });
    }
    if (s.engineSwitchBusyMcp && !_busyMcpDialogOpen) {
      _busyMcpDialogOpen = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        _showBusyMcpSwitchDialog();
      });
    }
    final displayChanged = s.activeDisplayId != _lastUiActiveDisplayId;
    final controlRevoked = _lastUiControlEnabled && !s.controlEnabled;
    final uiChanged = s.phase != _lastUiPhase ||
        s.controlEnabled != _lastUiControlEnabled ||
        s.hostAudioEnabled != _lastUiHostAudioEnabled ||
        s.audioMuted != _lastUiAudioMuted ||
        s.hostInSecureDesktop != _lastUiSecureDesktop ||
        s.hostElevatedConnected != _lastUiElevatedConnected ||
        s.displays.length != _lastUiDisplayCount ||
        displayChanged ||
        s.privacyCurtain != _lastUiPrivacyCurtain ||
        !identical(s.hostDisplayModes, _lastUiHostDisplayModes) ||
        !identical(s.hostDisplayModeState, _lastUiHostDisplayModeState) ||
        s.hostDisplayModesLoading != _lastUiHostDisplayModesLoading ||
        s.engineMode != _lastUiEngineMode ||
        s.engineSwitching != _lastUiEngineSwitching ||
        s.machConfig != _lastUiMachConfig ||
        s.hostDisplayRefreshHz != _lastUiHostRefreshHz ||
        s.machFallbackNotice != _lastUiMachFallbackNotice ||
        s.machNativeTextureId != _lastUiMachTextureId ||
        s.machActivePipeline != _lastUiMachPipeline ||
        s.machNativeWidth != _lastUiMachWidth ||
        s.machNativeHeight != _lastUiMachHeight ||
        s.cruiseCasLevel != _lastUiCruiseCasLevel ||
        (s.phase != SessionPhase.connected && s.statusMessage != _lastUiStatusMsg);
    if (!uiChanged) return;
    _lastUiPhase = s.phase;
    _lastUiControlEnabled = s.controlEnabled;
    if (!s.controlEnabled && _dragLocked) {
      _dragLocked = false;
    }
    if (controlRevoked) {
      _showManualDisplayModes = false;
      final dismissSheet = _dismissPortraitManualSheet;
      _dismissPortraitManualSheet = null;
      dismissSheet?.call();
    }
    _lastUiHostAudioEnabled = s.hostAudioEnabled;
    _lastUiAudioMuted = s.audioMuted;
    _lastUiSecureDesktop = s.hostInSecureDesktop;
    _lastUiElevatedConnected = s.hostElevatedConnected;
    _lastUiDisplayCount = s.displays.length;
    _lastUiActiveDisplayId = s.activeDisplayId;
    _lastUiPrivacyCurtain = s.privacyCurtain;
    _lastUiHostDisplayModes = s.hostDisplayModes;
    _lastUiHostDisplayModeState = s.hostDisplayModeState;
    _lastUiHostDisplayModesLoading = s.hostDisplayModesLoading;
    _lastUiEngineMode = s.engineMode;
    _lastUiEngineSwitching = s.engineSwitching;
    _lastUiMachConfig = s.machConfig;
    _lastUiHostRefreshHz = s.hostDisplayRefreshHz;
    _lastUiMachFallbackNotice = s.machFallbackNotice;
    _lastUiMachTextureId = s.machNativeTextureId;
    _lastUiMachPipeline = s.machActivePipeline;
    _lastUiMachWidth = s.machNativeWidth;
    _lastUiMachHeight = s.machNativeHeight;
    _lastUiCruiseCasLevel = s.cruiseCasLevel;
    _lastUiStatusMsg = s.statusMessage;
    _syncPointerCaptureWithUi();
    setState(() {});
    if (displayChanged && _drawerOpen && _drawerTab == 0) {
      _requestHostDisplayModes(force: true);
    }
  }

  Future<void> _showMachTrafficGuardSheet(MachTrafficGuardPrompt prompt) async {
    final c = AirDeskColors.darkMach;
    await _runStageModal(
      () => showModalBottomSheet<void>(
        context: context,
        backgroundColor: c.surface,
        shape: const RoundedRectangleBorder(
          borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
        ),
        builder: (ctx) {
          return SafeArea(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(18, 16, 18, 18),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Icon(Icons.warning_amber_rounded, color: c.warn, size: 22),
                      const SizedBox(width: 8),
                      Expanded(
                        child: Text(
                          '音爆满码 · 高流量提醒',
                          style: TextStyle(
                            fontSize: 16,
                            fontWeight: FontWeight.w700,
                            color: c.textPrimary,
                          ),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  Text(
                    '检测到当前处于 ${prompt.reasonLabel}，音爆模式预计每分钟消耗约 ${prompt.estimatedMbPerMin} MB 流量。',
                    style: TextStyle(fontSize: 13.5, color: c.textSecondary, height: 1.45),
                  ),
                  const SizedBox(height: 16),
                  SizedBox(
                    width: double.infinity,
                    child: FilledButton(
                      onPressed: () {
                        Navigator.of(ctx).pop();
                        widget.session.dismissMachTrafficGuard(suppressForSession: true);
                        unawaited(widget.session.switchEngineMode(EngineMode.cruise));
                      },
                      child: const Text('切回巡航省流'),
                    ),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      Expanded(
                        child: OutlinedButton(
                          onPressed: () {
                            Navigator.of(ctx).pop();
                            unawaited(widget.session.applyMachRelayCap20M());
                          },
                          child: const Text('限速 20Mbps 继续'),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Expanded(
                        child: TextButton(
                          onPressed: () {
                            Navigator.of(ctx).pop();
                            widget.session.dismissMachTrafficGuard(suppressForSession: true);
                          },
                          child: const Text('保持满码继续'),
                        ),
                      ),
                    ],
                  ),
                ],
              ),
            ),
          );
        },
      ),
    );
    _machGuardDialogOpen = false;
    if (widget.session.machTrafficGuardPrompt != null) {
      widget.session.dismissMachTrafficGuard(suppressForSession: true);
    }
  }

  Future<void> _showBusyMcpSwitchDialog() async {
    final force = await _runStageModal(
      () => showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text('AI 代理正在操作桌面'),
          content: const Text('当前电脑端 AI 代理正在执行桌面操作，强制切换引擎会重建视频通道约 1 秒。确定继续吗？'),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(false),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () => Navigator.of(ctx).pop(true),
              child: const Text('强制切换'),
            ),
          ],
        ),
      ),
    );
    _busyMcpDialogOpen = false;
    widget.session.engineSwitchBusyMcp = false;
    if (force == true && mounted) {
      final target = widget.session.pendingEngineSwitchTarget ??
          (widget.session.engineMode == EngineMode.mach
              ? EngineMode.cruise
              : EngineMode.mach);
      unawaited(widget.session.switchEngineMode(target, force: true));
    } else {
      widget.session.pendingEngineSwitchTarget = null;
    }
  }

  void _showToast(String msg) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(
        SnackBar(
          content: Text(
            msg,
            style: const TextStyle(color: Colors.white, fontSize: 12.5),
          ),
          backgroundColor: const Color(0xE60F172A),
          behavior: SnackBarBehavior.floating,
          elevation: 6,
          margin: const EdgeInsets.fromLTRB(48, 0, 48, 18),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12),
            side: const BorderSide(color: Color(0xFF334155)),
          ),
          duration: const Duration(seconds: 2),
        ),
      );
  }

  void _releaseDragLockIfNeeded({bool notifyUi = false}) {
    if (!_dragLocked) return;
    _dragLocked = false;
    if (widget.session.controlEnabled) {
      widget.session.sendReliable({'t': 'm:btn', 'button': 'left', 'state': 'up'});
    }
    if (notifyUi && mounted) setState(() {});
  }

  void _toggleDragLock() {
    if (!widget.session.controlEnabled) return;
    final next = !_dragLocked;
    setState(() => _dragLocked = next);
    widget.session.sendReliable({'t': 'm:btn', 'button': 'left', 'state': next ? 'down' : 'up'});
  }

  Future<void> _ensureCasShaderLoaded() async {
    if (_casShaderCtrl.isReady || _casShaderCtrl.hasFailed) return;
    final ok = await _casShaderCtrl.ensureLoaded();
    if (!mounted) return;
    if (!ok && _casShaderCtrl.hasFailed) {
      _showToast('当前设备 GPU 锐化初始化失败，已自动回退原生画面');
    }
    setState(() {});
  }

  @override
  void dispose() {
    _casShaderCtrl.dispose();
    _releaseDragLockIfNeeded();
    _releaseLockedMods(notifyUi: false);
    WidgetsBinding.instance.removeObserver(this);
    _longPressTimer?.cancel();
    _cursorHideTimer?.cancel();
    _toastSub?.cancel();
    _clipSub?.cancel();
    _hwSub?.cancel();
    _intentSub?.cancel();
    NativeBridge.clearClipboardImageCache();
    widget.session.remoteRenderer.removeListener(_onRendererValueChanged);
    widget.session.remoteCursorNorm.removeListener(_onRemoteCursorUpdated);
    widget.session.mobileAgent.removeListener(_onMobileAgentChanged);
    widget.session.removeListener(_onSessionUpdated);
    NativeBridge.setPointerCapture(false);
    NativeBridge.setCaptureExternalInput(false);
    NativeBridge.setLowLatencyLocks(false);
    NativeBridge.mobileAgentSetInAppApprovalHostActive(false);
    widget.session.mobileAgent.repostCurrentApprovalToNative();
    NativeBridge.exitStreamFullscreen();
    _localCursorNorm.dispose();
    _zoomCtrl.dispose();
    _imeCtrl.dispose();
    super.dispose();
  }

  Future<void> _exitStage() async {
    _releaseDragLockIfNeeded();
    await widget.session.disconnect();
    if (mounted) Navigator.of(context).pop();
  }

  /// Inverse-maps screen coordinates (inside the interactive stage box) to normalized [0..1]
  /// desktop coordinates taking into account zoom/pan, aspect adaptation, and zero-crop fill ratio.
  Offset? _screenToNormalizedDesktop(Offset localPos, Size stageSize) {
    if (stageSize.width <= 0 || stageSize.height <= 0) return null;
    final Matrix4 inv = Matrix4.inverted(_zoomCtrl.value);
    final Offset childPos = MatrixUtils.transformPoint(inv, localPos);
    final useMachNativeDim = widget.session.engineMode == EngineMode.mach &&
        widget.session.machNativeTextureId != null &&
        widget.session.machNativeWidth > 0 &&
        widget.session.machNativeHeight > 0;
    final rect = computeStageVideoRect(
      stageSize: stageSize,
      renderer: widget.session.remoteRenderer,
      scaleMode: _scaleMode,
      fillRatio: _fillRatio,
      fallbackTxW: useMachNativeDim ? widget.session.machNativeWidth : widget.session.telemetry.txW,
      fallbackTxH: useMachNativeDim ? widget.session.machNativeHeight : widget.session.telemetry.txH,
      videoW: useMachNativeDim ? widget.session.machNativeWidth.toDouble() : null,
      videoH: useMachNativeDim ? widget.session.machNativeHeight.toDouble() : null,
      rotation: useMachNativeDim ? 0 : widget.session.remoteRenderer.value.rotation,
    );
    if (rect.width <= 0 || rect.height <= 0) return null;

    final nx = ((childPos.dx - rect.left) / rect.width).clamp(0.0, 1.0);
    final ny = ((childPos.dy - rect.top) / rect.height).clamp(0.0, 1.0);
    return Offset(nx, ny);
  }

  /// Applies double-click snapping to a direct-touch tap that is about to be sent.
  ///
  /// Returns [norm] unchanged unless it qualifies as the second tap of a
  /// double-click, in which case the first tap's exact position is returned so
  /// both clicks land on the same host pixel.
  Offset _snapDirectTap(Offset norm) {
    final useMachNativeDim = widget.session.machActivePipeline == 'mach_native' &&
        widget.session.machNativeWidth > 0 &&
        widget.session.machNativeHeight > 0;
    final eff = effectiveStageVideoSize(
      renderer: widget.session.remoteRenderer,
      fallbackTxW: useMachNativeDim ? widget.session.machNativeWidth : widget.session.telemetry.txW,
      fallbackTxH: useMachNativeDim ? widget.session.machNativeHeight : widget.session.telemetry.txH,
      videoW: useMachNativeDim ? widget.session.machNativeWidth.toDouble() : null,
      videoH: useMachNativeDim ? widget.session.machNativeHeight.toDouble() : null,
      rotation: useMachNativeDim ? 0 : widget.session.remoteRenderer.value.rotation,
    );
    return _doubleTapSnap.snap(
      norm,
      videoWidthPx: eff.width,
      videoHeightPx: eff.height,
    );
  }

  void _handlePointerDown(PointerDownEvent ev, Size stageSize) {
    if (_pointerCaptureSuspendedByEscape) {
      _pointerCaptureSuspendedByEscape = false;
      _syncPointerCaptureWithUi();
    }
    _activePointers.add(ev.pointer);
    _maxPointerCount = math.max(_maxPointerCount, _activePointers.length);
    if (_inputMode == InputControlMode.touchpad) {
      final isZoomedIn = _zoomCtrl.value.getMaxScaleOnAxis() > 1.01;
      if (_activePointers.length == 1 && !isZoomedIn) {
        _touchpadPointerId = ev.pointer;
        _downFocal = ev.localPosition;
        _lastSingleFocal = ev.localPosition;
        _downAt = DateTime.now();
        _isTouchpadSliding = true;
        _cursorHideTimer?.cancel();
      } else {
        _touchpadPointerId = null;
        _isTouchpadSliding = false;
      }
      return;
    }
    if (_inputMode != InputControlMode.direct || !widget.session.controlEnabled) return;

    if (_activePointers.length > 1) {
      _longPressTimer?.cancel();
      _doubleTapSnap.reset();
      if (_dragSent) {
        widget.session.sendReliable({'t': 'm:btn', 'button': 'left', 'state': 'up'});
        _dragSent = false;
      }
      _directPointerId = null;
      return;
    }

    _directPointerId = ev.pointer;
    _downFocal = ev.localPosition;
    _lastSingleFocal = ev.localPosition;
    _downAt = DateTime.now();
    _dragSent = false;
    _longPressTriggered = false;

    final downNorm = _screenToNormalizedDesktop(ev.localPosition, stageSize);
    if (downNorm != null) {
      widget.session.sendReliable({'t': 'm:abs', 'x': downNorm.dx, 'y': downNorm.dy});
    }

    _longPressTimer?.cancel();
    if (ev.kind != PointerDeviceKind.mouse) {
      _longPressTimer = Timer(const Duration(milliseconds: 430), () {
        if (!mounted ||
            _dragSent ||
            _maxPointerCount > 1 ||
            _downFocal == null ||
            _directPointerId != ev.pointer) {
          return;
        }
        _longPressTriggered = true;
        _doubleTapSnap.reset();
        HapticFeedback.mediumImpact();
        final norm = _screenToNormalizedDesktop(_downFocal!, stageSize);
        if (norm != null) {
          widget.session.sendReliable({'t': 'm:abs', 'x': norm.dx, 'y': norm.dy});
        }
        widget.session.sendReliable({'t': 'm:btn', 'button': 'right', 'state': 'down'});
        widget.session.sendReliable({'t': 'm:btn', 'button': 'right', 'state': 'up'});
      });
    }
  }

  void _handlePointerMove(PointerMoveEvent ev, Size stageSize) {
    if (_inputMode == InputControlMode.touchpad) {
      if (!widget.session.controlEnabled ||
          _activePointers.length > 1 ||
          ev.pointer != _touchpadPointerId ||
          _zoomCtrl.value.getMaxScaleOnAxis() > 1.01) {
        return;
      }
      final prev = _lastSingleFocal ?? ev.localPosition;
      final dx = ev.localPosition.dx - prev.dx;
      final dy = ev.localPosition.dy - prev.dy;
      _lastSingleFocal = ev.localPosition;

      final speed = math.sqrt(dx * dx + dy * dy);
      final layoutScale = AirDeskLayoutMetrics.fromSize(stageSize).touchpadGainScale;
      final gain = (1.2 + math.min(2.2, speed * 0.08)) * layoutScale;
      if (dx.abs() > 0.2 || dy.abs() > 0.2) {
        final relDx = dx * gain;
        final relDy = dy * gain;
        widget.session.sendPointerFast({'t': 'm:rel', 'dx': relDx, 'dy': relDy});

        _isTouchpadSliding = true;
        final useMachNativeDim = widget.session.machActivePipeline == 'mach_native' &&
            widget.session.machNativeWidth > 0 &&
            widget.session.machNativeHeight > 0;
        final eff = effectiveStageVideoSize(
          renderer: widget.session.remoteRenderer,
          fallbackTxW: useMachNativeDim ? widget.session.machNativeWidth : widget.session.telemetry.txW,
          fallbackTxH: useMachNativeDim ? widget.session.machNativeHeight : widget.session.telemetry.txH,
          videoW: useMachNativeDim ? widget.session.machNativeWidth.toDouble() : null,
          videoH: useMachNativeDim ? widget.session.machNativeHeight.toDouble() : null,
          rotation: useMachNativeDim ? 0 : widget.session.remoteRenderer.value.rotation,
        );
        final nextX = (_virtualCursorPos.dx + relDx / eff.width).clamp(0.0, 1.0);
        final nextY = (_virtualCursorPos.dy + relDy / eff.height).clamp(0.0, 1.0);
        _virtualCursorPos = Offset(nextX, nextY);
        _localCursorNorm.value = _virtualCursorPos;
        _cursorHideTimer?.cancel();
      }
      return;
    }
    if (_inputMode != InputControlMode.direct || !widget.session.controlEnabled) return;
    if (_activePointers.length > 1 || ev.pointer != _directPointerId || _longPressTriggered) return;

    final totalMove = _downFocal != null ? (ev.localPosition - _downFocal!).distance : 0.0;
    if (totalMove > 8.0) {
      _longPressTimer?.cancel();
      _doubleTapSnap.reset();
      final norm = _screenToNormalizedDesktop(ev.localPosition, stageSize);
      if (norm != null) {
        if (!_dragSent) {
          _dragSent = true;
          widget.session.sendReliable({'t': 'm:abs', 'x': norm.dx, 'y': norm.dy});
          widget.session.sendReliable({'t': 'm:btn', 'button': 'left', 'state': 'down'});
        } else {
          widget.session.sendPointerFast({'t': 'm:abs', 'x': norm.dx, 'y': norm.dy});
        }
      }
    }
  }

  void _handlePointerUp(PointerUpEvent ev, Size stageSize) {
    _activePointers.remove(ev.pointer);
    if (_inputMode == InputControlMode.touchpad) {
      if (_activePointers.isEmpty) {
        _isTouchpadSliding = false;
        if (_localCursorNorm.value != null) {
          _cursorHideTimer?.cancel();
          _cursorHideTimer = Timer(const Duration(milliseconds: 450), () {
            if (mounted) _localCursorNorm.value = null;
          });
        }
        if (widget.session.controlEnabled && _zoomCtrl.value.getMaxScaleOnAxis() <= 1.01) {
          final elapsedMs = _downAt != null
              ? DateTime.now().difference(_downAt!).inMilliseconds
              : 999;
          final totalMove = _downFocal != null ? (ev.localPosition - _downFocal!).distance : 0.0;
          if (elapsedMs < 260 && totalMove < 12.0) {
            if (_maxPointerCount == 1) {
              widget.session.sendReliable({'t': 'm:btn', 'button': 'left', 'state': 'down'});
              widget.session.sendReliable({'t': 'm:btn', 'button': 'left', 'state': 'up'});
            } else if (_maxPointerCount == 2) {
              widget.session.sendReliable({'t': 'm:btn', 'button': 'right', 'state': 'down'});
              widget.session.sendReliable({'t': 'm:btn', 'button': 'right', 'state': 'up'});
            }
          }
        }
        _resetGestureState();
      }
      return;
    }
    if (_inputMode != InputControlMode.direct) return;
    _longPressTimer?.cancel();

    if (ev.pointer != _directPointerId || !widget.session.controlEnabled) {
      if (_activePointers.isEmpty) _resetGestureState();
      return;
    }

    if (_dragSent) {
      widget.session.sendReliable({'t': 'm:btn', 'button': 'left', 'state': 'up'});
    } else if (!_longPressTriggered && _maxPointerCount == 1 && _downFocal != null) {
      final elapsedMs = _downAt != null
          ? DateTime.now().difference(_downAt!).inMilliseconds
          : 999;
      if (elapsedMs < 350) {
        final rawNorm = _screenToNormalizedDesktop(_downFocal!, stageSize);
        if (rawNorm != null) {
          final norm = _snapDirectTap(rawNorm);
          widget.session.sendReliable({'t': 'm:abs', 'x': norm.dx, 'y': norm.dy});
        }
        widget.session.sendReliable({'t': 'm:btn', 'button': 'left', 'state': 'down'});
        widget.session.sendReliable({'t': 'm:btn', 'button': 'left', 'state': 'up'});
      }
    }

    if (_activePointers.isEmpty) _resetGestureState();
  }

  void _handlePointerCancel(PointerCancelEvent ev) {
    _activePointers.remove(ev.pointer);
    if (_inputMode == InputControlMode.touchpad) {
      if (ev.pointer == _touchpadPointerId) {
        _touchpadPointerId = null;
        _isTouchpadSliding = false;
      }
      if (_activePointers.isEmpty) _resetGestureState();
      return;
    }
    if (_inputMode != InputControlMode.direct) return;
    _longPressTimer?.cancel();
    _doubleTapSnap.reset();
    if (_dragSent && widget.session.controlEnabled) {
      widget.session.sendReliable({'t': 'm:btn', 'button': 'left', 'state': 'up'});
    }
    if (_activePointers.isEmpty) _resetGestureState();
  }

  void _onScaleStart(ScaleStartDetails details, Size stageSize) {
    _lastSingleFocal = details.localFocalPoint;
  }

  void _onScaleUpdate(ScaleUpdateDetails details, Size stageSize, {required bool enableInteractiveZoom}) {
    if (details.pointerCount >= 2) {
      if (!enableInteractiveZoom && _lastSingleFocal != null && widget.session.controlEnabled) {
        final dy = details.localFocalPoint.dy - _lastSingleFocal!.dy;
        if (dy.abs() >= 2.0) {
          widget.session.sendPointerFast({'t': 'm:whl', 'dy': (-dy / 22.0).clamp(-4.0, 4.0)});
        }
      }
      _lastSingleFocal = details.localFocalPoint;
    }
  }

  void _onScaleEnd(ScaleEndDetails details, Size stageSize) {
    // Touchpad single-finger cursor movement and taps are handled directly in Listener
    // so InteractiveViewer in portrait/freeZoom never steals single-finger touchpad gestures.
  }

  void _resetGestureState() {
    _isTouchpadSliding = false;
    _directPointerId = null;
    _touchpadPointerId = null;
    _downFocal = null;
    _lastSingleFocal = null;
    _downAt = null;
    _dragSent = false;
    _longPressTriggered = false;
    _maxPointerCount = 0;
    // Deliberately does NOT clear the double-tap anchor: this runs at the end of
    // every pointer-up, and the anchor must survive until the next tap so a
    // second tap can still be snapped. Drag / long press / multi-touch / cancel
    // clear it at their own call sites instead.
  }

  Future<void> _applyPreset(ScenePreset preset) async {
    await widget.storage.setScenePreset(preset);
    setState(() {
      _preset = preset;
      _contentHint = preset.contentHint;
    });
    widget.session.sendPolicy(
      preset: preset.id,
      resolution: preset.resolution,
      fps: preset.fps,
      maxBitrateKbps: preset.bitrateKbps,
      contentHint: preset.contentHint,
    );
    _showToast('已切换预设：${preset.label} (${preset.subtitle})');
  }

  void _releaseLockedMods({bool notifyUi = true}) {
    if (_lockedMods.isEmpty) return;
    final mods = _lockedMods.toList();
    _lockedMods.clear();
    if (widget.session.controlEnabled) {
      for (final m in mods) {
        widget.session.sendReliable({'t': 'k:up', 'code': m});
      }
    }
    if (notifyUi && mounted) setState(() {});
  }

  void _sendKeyTap(String code) {
    if (!widget.session.controlEnabled) {
      _showToast('当前为只读模式，请在电脑按 Ctrl+Alt+L 开启操控');
      return;
    }
    widget.session.sendReliable({'t': 'k:down', 'code': code});
    widget.session.sendReliable({'t': 'k:up', 'code': code});
    _releaseLockedMods();
  }

  void _toggleMod(String code) {
    if (!widget.session.controlEnabled) return;
    setState(() {
      if (_lockedMods.contains(code)) {
        _lockedMods.remove(code);
        widget.session.sendReliable({'t': 'k:up', 'code': code});
      } else {
        _lockedMods.add(code);
        widget.session.sendReliable({'t': 'k:down', 'code': code});
      }
    });
  }

  void _sendCombo(List<String> codes) {
    if (!widget.session.controlEnabled) {
      _showToast('当前为只读模式，请在电脑按 Ctrl+Alt+L 开启操控');
      return;
    }
    for (final c in codes) {
      widget.session.sendReliable({'t': 'k:down', 'code': c});
    }
    for (final c in codes.reversed) {
      widget.session.sendReliable({'t': 'k:up', 'code': c});
    }
  }

  void _toggleAudioFromUi() {
    if (!widget.session.controlEnabled) {
      if (widget.session.hostAudioEnabled) {
        widget.session.toggleAudioMute();
      } else {
        _showToast('当前为只读模式，需授予操控权或在电脑端开启声音');
      }
      return;
    }
    if (!widget.session.hostAudioEnabled) {
      widget.session.requestHostAudio(true);
      return;
    }
    if (widget.session.audioMuted) {
      widget.session.toggleAudioMute();
      return;
    }
    widget.session.requestHostAudio(false);
  }

  Future<void> _toggleHudFromUi() async {
    final next = !_showHud;
    await widget.storage.setShowHud(next);
    if (mounted) setState(() => _showHud = next);
  }

  Future<void> _pickAndSendFile() async {
    if (!widget.session.fileChannelReady) {
      _showToast('文件传输通道尚未就绪（请确认电脑端为 v0.5.11+）');
      return;
    }
    final picked = await NativeBridge.pickFileForTransfer();
    if (!mounted || picked == null) return;
    unawaited(widget.session.sendLocalFile(picked));
  }

  @override
  Widget build(BuildContext context) {
    final screenSize = MediaQuery.sizeOf(context);
    final orientation = MediaQuery.orientationOf(context);
    final kbHeight = MediaQuery.viewInsetsOf(context).bottom;
    final bottomSafePad = MediaQuery.paddingOf(context).bottom;

    return Theme(
      data: buildAirDeskDarkTheme(engineMode: widget.session.engineMode),
      child: PopScope(
      canPop: false,
      onPopInvokedWithResult: (didPop, _) {
        if (didPop) return;
        if (_drawerOpen) {
          setState(() => _drawerOpen = false);
          _syncPointerCaptureWithUi();
          return;
        }
        if (_showVkb) {
          _releaseLockedMods(notifyUi: false);
          setState(() => _showVkb = false);
          _syncPointerCaptureWithUi();
          return;
        }
        final now = DateTime.now();
        if (_lastBackSwipeAt != null &&
            now.difference(_lastBackSwipeAt!).inMilliseconds < 1800) {
          _exitStage();
        } else {
          _lastBackSwipeAt = now;
          _showToast('再按一次返回退出远程桌面');
        }
      },
      child: Scaffold(
        backgroundColor: Colors.black,
        resizeToAvoidBottomInset: false,
        body: LayoutBuilder(
          builder: (ctx, constraints) {
            final stageSize = Size(constraints.maxWidth, constraints.maxHeight);
            final isPortrait = stageSize.height > stageSize.width;
            final orientationChanged = _lastOrientation != null && _lastOrientation != orientation;
            final sizeFlipped = _lastStageSize != null &&
                ((_lastStageSize!.width - stageSize.width).abs() > 24 &&
                    (_lastStageSize!.height - stageSize.height).abs() > 24);
            if (orientationChanged || sizeFlipped) {
              _doubleTapSnap.reset();
              _zoomCtrl.value = Matrix4.identity();
              _activePointers.clear();
              _resetGestureState();
              _kbPanOffsetY = 0.0;
              _userOverrodeKbPan = false;
              _releaseDragLockIfNeeded();
            }
            _lastOrientation = orientation;
            _lastStageSize = stageSize;

            if (!isPortrait || kbHeight <= 80) {
              _userOverrodeKbPan = false;
              _kbPanOffsetY = 0.0;
            } else if (!_userOverrodeKbPan) {
              final useMachNativeDim = widget.session.engineMode == EngineMode.mach &&
                  widget.session.machNativeTextureId != null &&
                  widget.session.machNativeWidth > 0 &&
                  widget.session.machNativeHeight > 0;
              final videoRect = computeStageVideoRect(
                stageSize: stageSize,
                renderer: widget.session.remoteRenderer,
                scaleMode: _scaleMode,
                fillRatio: _fillRatio,
                fallbackTxW: useMachNativeDim ? widget.session.machNativeWidth : widget.session.telemetry.txW,
                fallbackTxH: useMachNativeDim ? widget.session.machNativeHeight : widget.session.telemetry.txH,
                videoW: useMachNativeDim ? widget.session.machNativeWidth.toDouble() : null,
                videoH: useMachNativeDim ? widget.session.machNativeHeight.toDouble() : null,
                rotation: useMachNativeDim ? 0 : widget.session.remoteRenderer.value.rotation,
              );
              final cursorNormY = _inputMode == InputControlMode.touchpad
                  ? _virtualCursorPos.dy
                  : (widget.session.remoteCursorNorm.value?.dy ?? _virtualCursorPos.dy);
              _kbPanOffsetY = computePortraitKeyboardPanOffsetY(
                stageHeight: stageSize.height,
                keyboardHeight: kbHeight,
                videoRect: videoRect,
                cursorNormY: cursorNormY,
              );
            }

            final activeCasLevel = widget.session.cruiseCasLevel;
            if (widget.session.engineMode == EngineMode.cruise &&
                activeCasLevel != CruiseCasLevel.off &&
                !_casShaderCtrl.isReady &&
                !_casShaderCtrl.hasFailed &&
                CruiseCasShaderController.isShaderSupported) {
              WidgetsBinding.instance.addPostFrameCallback((_) {
                if (mounted) _ensureCasShaderLoaded();
              });
            }
            final casFilter = widget.session.engineMode == EngineMode.cruise
                ? _casShaderCtrl.buildImageFilter(activeCasLevel)
                : null;
            final videoWidget = StageVideoLayer(
              stageSize: stageSize,
              renderer: widget.session.remoteRenderer,
              nativeTextureId: widget.session.machNativeTextureId,
              nativeVideoWidth: widget.session.machNativeWidth,
              nativeVideoHeight: widget.session.machNativeHeight,
              scaleMode: _scaleMode,
              fillRatio: _fillRatio,
              fallbackTxW: widget.session.telemetry.txW,
              fallbackTxH: widget.session.telemetry.txH,
              localCursorNorm: _localCursorNorm,
              inputMode: _inputMode,
              engineMode: widget.session.engineMode,
              casLevel: activeCasLevel,
              casImageFilter: casFilter,
            );
            final enableInteractiveZoom = _scaleMode == ViewScaleMode.freeZoom || isPortrait;

            return Stack(
              children: [
                Positioned.fill(
                  child: Transform.translate(
                    offset: Offset(0, -_kbPanOffsetY),
                    child: Listener(
                      onPointerDown: (ev) => _handlePointerDown(ev, stageSize),
                      onPointerMove: (ev) => _handlePointerMove(ev, stageSize),
                      onPointerUp: (ev) => _handlePointerUp(ev, stageSize),
                      onPointerCancel: _handlePointerCancel,
                      child: GestureDetector(
                        behavior: HitTestBehavior.opaque,
                        onScaleStart: (d) => _onScaleStart(d, stageSize),
                        onScaleUpdate: (d) {
                          if (isPortrait && kbHeight > 80 && d.pointerCount >= 2) {
                            _userOverrodeKbPan = true;
                          }
                          _onScaleUpdate(
                            d,
                            stageSize,
                            enableInteractiveZoom: enableInteractiveZoom,
                          );
                        },
                        onScaleEnd: (d) => _onScaleEnd(d, stageSize),
                        child: enableInteractiveZoom
                            ? InteractiveViewer(
                                transformationController: _zoomCtrl,
                                minScale: 1.0,
                                maxScale: 4.0,
                                panEnabled: true,
                                scaleEnabled: true,
                                onInteractionStart: (_) {
                                  if (isPortrait && kbHeight > 80) {
                                    _userOverrodeKbPan = true;
                                  }
                                },
                                child: SizedBox.expand(child: videoWidget),
                              )
                            : SizedBox.expand(child: videoWidget),
                      ),
                    ),
                  ),
                ),

                if (widget.session.engineSwitching)
                  Positioned.fill(
                    child: Container(
                      color: const Color(0xCC0D0E10),
                      alignment: Alignment.center,
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          const CircularProgressIndicator(),
                          const SizedBox(height: 14),
                          Text(
                            widget.session.engineMode == EngineMode.mach
                                ? '正在切换串流引擎，约 1 秒恢复画面...'
                                : '正在切换至音爆满码引擎，约 1 秒恢复画面...',
                            style: const TextStyle(color: Colors.white, fontSize: 14),
                          ),
                        ],
                      ),
                    ),
                  ),

                if (widget.session.phase != SessionPhase.connected &&
                    !widget.session.engineSwitching)
                  Positioned.fill(
                    child: Container(
                      color: const Color(0xB805070A),
                      alignment: Alignment.center,
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          const CircularProgressIndicator(),
                          const SizedBox(height: 14),
                          Text(
                            widget.session.statusMessage,
                            style: const TextStyle(color: Colors.white, fontSize: 14),
                          ),
                          const SizedBox(height: 14),
                          Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              OutlinedButton(
                                onPressed: () => widget.session.reconnectSaved(),
                                child: const Text('重试直连'),
                              ),
                              const SizedBox(width: 10),
                              FilledButton(
                                style: FilledButton.styleFrom(backgroundColor: const Color(0xFFDC2626)),
                                onPressed: _exitStage,
                                child: const Text('返回首页'),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                  ),

                if (widget.session.phase == SessionPhase.connected &&
                    widget.session.hostInSecureDesktop)
                  Positioned(
                    top: 12,
                    left: 16,
                    right: 16,
                    child: SafeArea(
                      bottom: false,
                      child: Center(
                        child: StageSecureDesktopBanner(
                          elevatedConnected: widget.session.hostElevatedConnected,
                          controlEnabled: widget.session.controlEnabled,
                          onSendEsc: () {
                            _sendKeyTap('Escape');
                            _showToast('已发送 Esc（取消 UAC）');
                          },
                          onSendAltY: () {
                            _sendCombo(['AltLeft', 'KeyY']);
                            _showToast('已发送 Alt+Y（允许 UAC）');
                          },
                        ),
                      ),
                    ),
                  ),

                if (_showHud)
                  Positioned(
                    top: 10,
                    left: 14,
                    child: StageTelemetryHud(session: widget.session),
                  ),

                if (_showShortcutBar && !_showVkb && widget.session.phase == SessionPhase.connected)
                  Positioned(
                    top: _showHud ? 58.0 : 10.0,
                    left: _shortcutBarExpanded ? 64 : 12,
                    right: _shortcutBarExpanded ? 64 : null,
                    child: SafeArea(
                      bottom: false,
                      child: Align(
                        alignment: _shortcutBarExpanded ? Alignment.topCenter : Alignment.topLeft,
                        child: StageShortcutBar(
                          items: _shortcutItems,
                          expanded: _shortcutBarExpanded,
                          controlEnabled: widget.session.controlEnabled,
                          onToggleExpanded: (exp) => setState(() => _shortcutBarExpanded = exp),
                          onTriggerCombo: (codes) {
                            _releaseLockedMods();
                            if (codes.length == 1) {
                              _sendKeyTap(codes.first);
                            } else if (codes.length > 1) {
                              _sendCombo(codes);
                            }
                          },
                          onEdit: () async {
                            final updated = await showShortcutBarEditorDialog(context, _shortcutItems);
                            if (updated == null || !mounted) return;
                            await widget.storage.setShortcutBarItemsJson(
                              encodeShortcutItemsJson(updated),
                            );
                            if (!mounted) return;
                            setState(() => _shortcutItems = updated);
                          },
                        ),
                      ),
                    ),
                  ),

                if (widget.session.phase == SessionPhase.connected &&
                    widget.session.controlEnabled &&
                    widget.session.hostDisplayModeState.isPendingConfirm)
                  Positioned(
                    top: widget.session.hostInSecureDesktop ? 92.0 : 12.0,
                    left: 16,
                    right: 16,
                    child: SafeArea(
                      bottom: false,
                      child: Center(
                        child: StageDisplayConfirmBanner(
                          state: widget.session.hostDisplayModeState,
                          onConfirm: () => widget.session.confirmHostDisplayMode(),
                          onRevert: () => widget.session.revertHostDisplayMode(
                            deviceName: widget.session.hostDisplayModeState.deviceName,
                          ),
                        ),
                      ),
                    ),
                  ),

                if (_inputMode == InputControlMode.touchpad)
                  Positioned(
                    left: (_touchpadSplitLayout && _touchpadLeftHanded) ? null : 14,
                    right: (_touchpadSplitLayout && _touchpadLeftHanded) ? 14 : null,
                    bottom: (_showVkb ? 175.0 : 16.0) + bottomSafePad + (kbHeight > 0 ? kbHeight : 0.0),
                    child: StageTouchpadQuickButtons(
                      controlEnabled: widget.session.controlEnabled,
                      splitLayout: _touchpadSplitLayout,
                      dragLocked: _dragLocked,
                      onToggleDragLock: _toggleDragLock,
                      onMouseButton: (button, state) {
                        widget.session.sendReliable({'t': 'm:btn', 'button': button, 'state': state});
                      },
                    ),
                  ),

                if (_inputMode == InputControlMode.touchpad && _touchpadSplitLayout)
                  Positioned(
                    left: _touchpadLeftHanded ? 10 : null,
                    right: _touchpadLeftHanded ? null : 10,
                    top: math.max(56.0, (stageSize.height - 156.0) / 2),
                    child: StageTouchpadScrollStrip(
                      controlEnabled: widget.session.controlEnabled,
                      onScrollDelta: (dy) {
                        widget.session.sendPointerFast({'t': 'm:whl', 'dy': dy});
                      },
                    ),
                  ),

                if (_showVkb)
                  Positioned(
                    left: 0,
                    right: 0,
                    bottom: kbHeight,
                    child: StageVirtualKeyboard(
                      imeController: _imeCtrl,
                      lockedMods: _lockedMods,
                      controlEnabled: widget.session.controlEnabled,
                      onKeyTap: _sendKeyTap,
                      onToggleMod: _toggleMod,
                      onCombo: _sendCombo,
                      onSendText: () {
                        final txt = _imeCtrl.text;
                        if (txt.isEmpty) return;
                        widget.session.sendReliable({'t': 'text:unicode', 'text': txt});
                        _imeCtrl.clear();
                      },
                      onSendSas: () => widget.session.sendReliable({'t': 'sys:sas'}),
                      onHide: () {
                        _releaseLockedMods(notifyUi: false);
                        setState(() => _showVkb = false);
                        _syncPointerCaptureWithUi();
                      },
                    ),
                  ),

                Positioned(
                  right: _orbX.clamp(8.0, math.max(8.0, screenSize.width - 56)),
                  top: _orbY.clamp(8.0, math.max(8.0, screenSize.height - 56)),
                  child: GestureDetector(
                    onPanUpdate: (d) {
                      setState(() {
                        _orbX = (_orbX - d.delta.dx).clamp(8.0, screenSize.width - 56);
                        _orbY = (_orbY + d.delta.dy).clamp(8.0, screenSize.height - 56);
                      });
                    },
                    onTap: () {
                      final nextOpen = !_drawerOpen;
                      setState(() {
                        _drawerOpen = nextOpen;
                        if (!nextOpen) _showManualDisplayModes = false;
                      });
                      _syncPointerCaptureWithUi();
                      if (nextOpen && _drawerTab == 0) {
                        _requestHostDisplayModes();
                      }
                    },
                    child: Opacity(
                      opacity: _drawerOpen ? 0.96 : 0.42,
                      child: Container(
                        width: 44,
                        height: 44,
                        decoration: BoxDecoration(
                          color: const Color(0xCC16171B),
                          shape: BoxShape.circle,
                          border: Border.all(
                            color: widget.session.controlEnabled
                                ? const Color(0xFF22C55E)
                                : const Color(0xFF2F6FEB),
                            width: 1.5,
                          ),
                          boxShadow: const [
                            BoxShadow(color: Colors.black54, blurRadius: 8),
                          ],
                        ),
                        child: Icon(
                          _drawerOpen ? Icons.close : Icons.tune_rounded,
                          color: Colors.white,
                          size: 20,
                        ),
                      ),
                    ),
                  ),
                ),

                if (_drawerOpen)
                  Positioned(
                    right: AirDeskLayoutMetrics.fromSize(screenSize).stageDrawerFloating ? 16 : 12,
                    top: AirDeskLayoutMetrics.fromSize(screenSize).stageDrawerFloating ? 16 : 12,
                    bottom: AirDeskLayoutMetrics.fromSize(screenSize).stageDrawerFloating ? null : 12,
                    width: AirDeskLayoutMetrics.fromSize(screenSize).stageDrawerWidth,
                    height: AirDeskLayoutMetrics.fromSize(screenSize).stageDrawerFloating
                        ? math.min(screenSize.height - 32, 680.0)
                        : null,
                    child: StageControlDrawer(
                      session: widget.session,
                      activeTab: _drawerTab,
                      preset: _preset,
                      scaleMode: _scaleMode,
                      fillRatio: _fillRatio,
                      inputMode: _inputMode,
                      contentHint: _contentHint,
                      preferHevc: _preferHevc,
                      pointerCaptureEnabled: _pointerCaptureEnabled,
                      autoSyncClipboard: _autoSyncClipboard,
                      showHud: _showHud,
                      showVkb: _showVkb,
                      streamOrientation: _streamOrientation,
                      keyRemapMode: _keyRemapMode,
                      onChangeKeyRemapMode: (mode) async {
                        if (mode == _keyRemapMode) return;
                        if (widget.session.controlEnabled) {
                          widget.session.sendReliable({
                            't': 'k:release_all',
                            'reason': 'key_remap_changed',
                          });
                        }
                        await widget.storage.setKeyRemapMode(mode.wireValue);
                        if (!mounted) return;
                        setState(() => _keyRemapMode = mode);
                        _showToast('外接键盘映射已切换：${mode.labelZh}');
                      },
                      touchpadSplitLayout: _touchpadSplitLayout,
                      touchpadLeftHanded: _touchpadLeftHanded,
                      showShortcutBar: _showShortcutBar,
                      showManualDisplayModes: _showManualDisplayModes,
                      onTabChanged: (i) {
                        setState(() {
                          _drawerTab = i;
                          if (i != 0) _showManualDisplayModes = false;
                        });
                        if (i == 0) {
                          _requestHostDisplayModes();
                        }
                      },
                      onApplyPreset: _applyPreset,
                      onRefreshHostDisplayModes: () => _requestHostDisplayModes(force: true),
                      onSelectHostDisplayMode: _handleSelectHostDisplayMode,
                      onRevertHostDisplayMode: (dev) {
                        widget.session.revertHostDisplayMode(deviceName: dev);
                      },
                      onOpenManualDisplayModes: _handleOpenManualDisplayModes,
                      onCloseManualDisplayModes: () {
                        setState(() => _showManualDisplayModes = false);
                      },
                      onSwitchDisplay: (displayId) {
                        setState(() => _showManualDisplayModes = false);
                        widget.session.switchDisplay(displayId);
                      },
                      onChangeScaleMode: (m) async {
                        await widget.storage.setViewScaleMode(m);
                        if (!mounted) return;
                        setState(() {
                          _scaleMode = m;
                          if (m != ViewScaleMode.freeZoom) {
                            _zoomCtrl.value = Matrix4.identity();
                          }
                        });
                      },
                      onPreviewFillRatio: (v) => setState(() => _fillRatio = v),
                      onCommitFillRatio: (ratio) async {
                        setState(() => _fillRatio = ratio);
                        await widget.storage.setFillRatio(ratio);
                      },
                      onChangeInputMode: (m) async {
                        _releaseDragLockIfNeeded();
                        await widget.storage.setInputControlMode(m);
                        if (mounted) setState(() => _inputMode = m);
                        _doubleTapSnap.reset();
                      },
                      onChangeStreamOrientation: (mode) async {
                        await widget.storage.setStreamOrientation(mode);
                        await NativeBridge.setStreamOrientation(mode);
                        if (!mounted) return;
                        setState(() => _streamOrientation = mode);
                        final toastText = switch (mode) {
                          'portrait' => '已切换至竖屏单手应急模式',
                          'landscape' => '已切换至横屏模式',
                          _ => '已切换至跟随系统方向',
                        };
                        _showToast(toastText);
                      },
                      onChangeTouchpadSplitLayout: (v) async {
                        if (!v) _releaseDragLockIfNeeded();
                        await widget.storage.setTouchpadSplitLayout(v);
                        if (mounted) setState(() => _touchpadSplitLayout = v);
                      },
                      onChangeTouchpadLeftHanded: (v) async {
                        await widget.storage.setTouchpadLeftHanded(v);
                        if (mounted) setState(() => _touchpadLeftHanded = v);
                      },
                      onToggleShortcutBar: (v) async {
                        await widget.storage.setShowShortcutBar(v);
                        if (mounted) setState(() => _showShortcutBar = v);
                      },
                      onChangeContentHint: (hint) {
                        setState(() => _contentHint = hint);
                        widget.session.sendPolicy(
                          preset: _preset.id,
                          resolution: _preset.resolution,
                          fps: _preset.fps,
                          maxBitrateKbps: _preset.bitrateKbps,
                          contentHint: hint,
                        );
                      },
                      onChangePreferHevc: (preferHevc) async {
                        await widget.storage.setPreferHevc(preferHevc);
                        if (mounted) setState(() => _preferHevc = preferHevc);
                        _showToast(
                          preferHevc
                              ? '已设为优先 H.265 (HEVC)（点工具页「重连会话」生效）'
                              : '已设为 H.264 通用硬解（点工具页「重连会话」生效）',
                        );
                      },
                      onChangePointerCapture: (v) async {
                        await widget.storage.setPointerCaptureEnabled(v);
                        if (!mounted) return;
                        setState(() => _pointerCaptureEnabled = v);
                        _syncPointerCaptureWithUi();
                        _showToast(v ? '已开启外接鼠标 Pointer Capture（收起抽屉后生效）' : '已关闭 Pointer Capture');
                      },
                      onChangeAutoClipboard: (v) async {
                        await widget.storage.setAutoSyncClipboard(v);
                        if (mounted) setState(() => _autoSyncClipboard = v);
                      },
                      onToggleAudio: _toggleAudioFromUi,
                      onToggleHud: _toggleHudFromUi,
                      onToggleVkb: () {
                        final nextVkb = !_showVkb;
                        if (!nextVkb) _releaseLockedMods(notifyUi: false);
                        setState(() {
                          _showVkb = nextVkb;
                          _drawerOpen = false;
                        });
                        _syncPointerCaptureWithUi();
                      },
                      onPullClipboard: () => widget.session.sendReliable({'t': 'clip:pull', 'prefer': 'auto'}),
                      onPushClipboard: () async {
                        final imgPng = await NativeBridge.readClipboardImagePng();
                        if (imgPng != null && imgPng.isNotEmpty) {
                          await widget.session.sendClipboardImagePng(imgPng);
                          return;
                        }
                        final data = await Clipboard.getData(Clipboard.kTextPlain);
                        final txt = data?.text ?? '';
                        if (txt.isEmpty) {
                          _showToast('手机剪贴板为空');
                        } else {
                          _lastSyncedClip = txt;
                          widget.session.sendReliable({'t': 'clip:push', 'text': txt});
                          _showToast('已发送剪贴板到电脑');
                        }
                      },
                      onPickAndSendClipboardImage: () async {
                        final pngBytes = await NativeBridge.pickImageForClipboard();
                        if (pngBytes == null || pngBytes.isEmpty) return;
                        await widget.session.sendClipboardImagePng(pngBytes);
                      },
                      onTogglePrivacyCurtain: (enabled) {
                        widget.session.setRemotePrivacyCurtain(enabled);
                      },
                      onPickAndSendFile: _pickAndSendFile,
                      onEnterPip: () async {
                        setState(() => _drawerOpen = false);
                        final ok = await NativeBridge.enterPipMode();
                        if (!ok) _showToast('当前系统或桌面模式不支持画中画');
                      },
                      onReconnect: () {
                        setState(() => _drawerOpen = false);
                        widget.session.reconnectSaved();
                      },
                      onCloseDrawer: () {
                        setState(() {
                          _drawerOpen = false;
                          _showManualDisplayModes = false;
                        });
                        _syncPointerCaptureWithUi();
                      },
                      onExitStage: _exitStage,
                    ),
                  ),
                Positioned(
                  top: (_showHud ? 58.0 : 10.0) +
                      (_showShortcutBar && !_showVkb ? 44.0 : 0.0),
                  left: 12,
                  child: ListenableBuilder(
                    listenable: widget.session.mobileAgent,
                    builder: (context, _) {
                      final agent = widget.session.mobileAgent;
                      if (widget.session.phase != SessionPhase.connected ||
                          agent.isEphemeralSession) {
                        return const SizedBox.shrink();
                      }
                      return SafeArea(
                        bottom: false,
                        right: false,
                        child: AgentStatusPill(
                          executor: agent,
                          onOpenSettings: () async {
                            setState(() => _mcpSheetOpen = true);
                            try {
                              await _runStageModal(
                                () => showMobileMcpQuickSheet(
                                  context: context,
                                  executor: agent,
                                  isChannelOpen: () =>
                                      widget.session.mobileAgentChannelOpen,
                                  onEmergencyStop: () => widget.session
                                      .triggerMobileAgentEmergencyStop('stage_sheet'),
                                  onEnableOrResume: () =>
                                      widget.session.enableOrResumeMobileAgent(),
                                  onResyncChannel: () =>
                                      widget.session.resyncMobileAgentChannel(),
                                  onReconnectSession: () =>
                                      widget.session.reconnectSaved(),
                                ),
                              );
                            } finally {
                              if (mounted) {
                                setState(() => _mcpSheetOpen = false);
                                _syncPointerCaptureWithUi();
                              }
                            }
                          },
                          onEmergencyStop: () => widget.session
                              .triggerMobileAgentEmergencyStop('stage_pill'),
                          onEnableOrResume: () =>
                              unawaited(widget.session.enableOrResumeMobileAgent()),
                        ),
                      );
                    },
                  ),
                ),
                Positioned(
                  left: 16,
                  right: 16,
                  bottom: 24,
                  child: ListenableBuilder(
                    listenable: widget.session.mobileAgent,
                    builder: (context, _) {
                      final approval =
                          widget.session.mobileAgent.currentApproval;
                      if (approval == null) {
                        return const SizedBox.shrink();
                      }
                      return SafeArea(
                        top: false,
                        child: Align(
                          alignment: Alignment.bottomCenter,
                          child: AgentApprovalCard(
                            key: ValueKey(approval.confirmId),
                            request: approval,
                            onDecision: (approved) =>
                                widget.session.mobileAgent.resolveApproval(
                              approval.confirmId,
                              approved,
                            ),
                          ),
                        ),
                      );
                    },
                  ),
                ),
              ],
            );
          },
        ),
      ),
    ),
    );
  }
}

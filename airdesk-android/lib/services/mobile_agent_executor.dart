import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';

import 'agent_rpc_service.dart';
import 'native_bridge.dart';
import 'storage_service.dart';

enum MobileAgentBridgeMode {
  off('off', '关闭'),
  readonly('readonly', '只读'),
  confirm('confirm', '审批'),
  full('full', '全权');

  final String wire;
  final String label;

  const MobileAgentBridgeMode(this.wire, this.label);

  static MobileAgentBridgeMode parse(String? raw, {bool isEphemeral = false}) {
    if (isEphemeral) return MobileAgentBridgeMode.off;
    return switch ((raw ?? '').trim().toLowerCase()) {
      'readonly' => MobileAgentBridgeMode.readonly,
      'confirm' => MobileAgentBridgeMode.confirm,
      'full' => MobileAgentBridgeMode.full,
      _ => MobileAgentBridgeMode.off,
    };
  }
}

class MobileAgentTiers {
  final bool appSandbox;
  final bool accessibility;
  final bool screenCapture;
  final bool overlayPermission;
  final bool notificationsEnabled;
  final bool shizuku;
  final String sandboxRoot;
  final String sandboxScope;

  const MobileAgentTiers({
    this.appSandbox = true,
    this.accessibility = false,
    this.screenCapture = false,
    this.overlayPermission = false,
    this.notificationsEnabled = true,
    this.shizuku = false,
    this.sandboxRoot = '',
    this.sandboxScope = '',
  });

  factory MobileAgentTiers.fromMap(Map<String, dynamic> map) {
    return MobileAgentTiers(
      appSandbox: map['appSandbox'] != false,
      accessibility: map['accessibility'] == true,
      screenCapture: map['screenCapture'] == true,
      overlayPermission: map['overlayPermission'] == true,
      notificationsEnabled: map['notificationsEnabled'] != false,
      shizuku: map['shizuku'] == true,
      sandboxRoot: (map['sandboxRoot'] ?? '').toString(),
      sandboxScope: (map['sandboxScope'] ?? '').toString(),
    );
  }

  Map<String, dynamic> toHelloMap() => {
        'appSandbox': appSandbox,
        'accessibility': accessibility,
        'screenCapture': screenCapture,
        'shizuku': shizuku,
        if (sandboxScope.isNotEmpty) 'sandboxScope': sandboxScope,
      };
}

class MobileAgentApprovalRequest {
  final String confirmId;
  final String reqId;
  final String tool;
  final String summary;
  final String detail;
  final String risk; // 'medium' | 'high'
  final int createdAtMs;
  final int timeoutMs;

  const MobileAgentApprovalRequest({
    required this.confirmId,
    required this.reqId,
    required this.tool,
    required this.summary,
    required this.detail,
    required this.risk,
    required this.createdAtMs,
    required this.timeoutMs,
  });
}

class MobileAgentAuditEntry {
  final int tsMs;
  final String tool;
  final String summary;
  final String outcome; // 'ok' | 'denied' | 'error' | 'blocked'
  final int durationMs;

  const MobileAgentAuditEntry({
    required this.tsMs,
    required this.tool,
    required this.summary,
    required this.outcome,
    required this.durationMs,
  });

  Map<String, dynamic> toJson() => {
        'tsMs': tsMs,
        'tool': tool,
        'summary': summary,
        'outcome': outcome,
        'durationMs': durationMs,
      };

  factory MobileAgentAuditEntry.fromJson(Map<String, dynamic> j) =>
      MobileAgentAuditEntry(
        tsMs: (j['tsMs'] as num?)?.toInt() ?? 0,
        tool: (j['tool'] ?? '').toString(),
        summary: (j['summary'] ?? '').toString(),
        outcome: (j['outcome'] ?? 'ok').toString(),
        durationMs: (j['durationMs'] as num?)?.toInt() ?? 0,
      );
}

class MobileAgentToolMeta {
  final String name;
  final bool requiresWrite;
  final bool requiresAccessibility;
  final bool requiresScreenCapture;
  final String risk;

  const MobileAgentToolMeta({
    required this.name,
    this.requiresWrite = false,
    this.requiresAccessibility = false,
    this.requiresScreenCapture = false,
    this.risk = 'low',
  });
}

/// Canonical Tier 1 + Tier 2 tool registry matching `protocol/airdesk-protocol.v2.json`.
const Map<String, MobileAgentToolMeta> kMobileAgentToolRegistry = {
  // Tier 1: App Sandbox
  'mobile_info': MobileAgentToolMeta(name: 'mobile_info'),
  'mobile_list_dir': MobileAgentToolMeta(name: 'mobile_list_dir'),
  'mobile_read_file': MobileAgentToolMeta(name: 'mobile_read_file'),
  'mobile_write_file': MobileAgentToolMeta(
    name: 'mobile_write_file',
    requiresWrite: true,
    risk: 'medium',
  ),
  'mobile_clipboard_get': MobileAgentToolMeta(name: 'mobile_clipboard_get'),
  'mobile_clipboard_set': MobileAgentToolMeta(
    name: 'mobile_clipboard_set',
    requiresWrite: true,
    risk: 'medium',
  ),
  'mobile_open_url': MobileAgentToolMeta(
    name: 'mobile_open_url',
    requiresWrite: true,
    risk: 'medium',
  ),
  'mobile_notify': MobileAgentToolMeta(
    name: 'mobile_notify',
    requiresWrite: true,
    risk: 'low',
  ),
  // Tier 2: UI Automation & On-Demand Screenshot
  'mobile_screenshot': MobileAgentToolMeta(
    name: 'mobile_screenshot',
    requiresScreenCapture: true,
  ),
  'mobile_ui_tree': MobileAgentToolMeta(
    name: 'mobile_ui_tree',
    requiresAccessibility: true,
  ),
  'mobile_tap': MobileAgentToolMeta(
    name: 'mobile_tap',
    requiresWrite: true,
    requiresAccessibility: true,
    risk: 'high',
  ),
  'mobile_swipe': MobileAgentToolMeta(
    name: 'mobile_swipe',
    requiresWrite: true,
    requiresAccessibility: true,
    risk: 'high',
  ),
  'mobile_input_text': MobileAgentToolMeta(
    name: 'mobile_input_text',
    requiresWrite: true,
    requiresAccessibility: true,
    risk: 'high',
  ),
  'mobile_key': MobileAgentToolMeta(
    name: 'mobile_key',
    requiresWrite: true,
    requiresAccessibility: true,
    risk: 'medium',
  ),
  'mobile_launch_app': MobileAgentToolMeta(
    name: 'mobile_launch_app',
    requiresWrite: true,
    risk: 'medium',
  ),
  'mobile_list_apps': MobileAgentToolMeta(name: 'mobile_list_apps'),
};

List<String> get kAllMobileAgentTools =>
    List<String>.unmodifiable(kMobileAgentToolRegistry.keys);

/// High-sensitivity system / security / password / authenticator packages that
/// must be rejected BEFORE prompting the user for confirmation.
const Set<String> kMobileSensitiveLaunchPackages = {
  'dev.airdesk.airdesk_app',
  'com.android.permissioncontroller',
  'com.google.android.permissioncontroller',
  'com.samsung.android.permissioncontroller',
  'com.android.packageinstaller',
  'com.google.android.packageinstaller',
  'com.miui.packageinstaller',
  'com.samsung.android.packageinstaller',
  'com.oplus.appdetail',
  'com.coloros.appdetail',
  'com.miui.securitycenter',
  'com.miui.securitycore',
  'com.lbe.security.miui',
  'com.coloros.safecenter',
  'com.oplus.safecenter',
  'com.oplus.securitypermission',
  'com.coloros.securitypermission',
  'com.huawei.systemmanager',
  'com.iqoo.secure',
  'com.vivo.permissionmanager',
  'com.android.systemui',
  'com.x8bit.bitwarden',
  'com.agilebits.onepassword',
  'com.onepassword.android',
  'com.lastpass.lpandroid',
  'com.dashlane',
  'keepass2android.keepass2android',
  'com.kunzisoft.keepass.free',
  'com.kunzisoft.keepass.libre',
  'proton.android.pass',
  'com.google.android.apps.authenticator2',
  'com.azure.authenticator',
  'com.microsoft.authenticator',
  'com.beemdevelopment.aegis',
  'com.authy.authy',
  'com.twofasapp',
  'com.yubico.yubioath',
  'com.bitwarden.authenticator',
  'com.duosecurity.duomobile',
  'com.okta.android.auth',
  'com.nordpass.android.app.password.manager',
  'com.enpass.android',
  'com.vivo.packageinstaller',
  'com.huawei.appmarket',
  'com.bbk.appstore',
  'com.heytap.market',
  'com.android.vending.billing',
};

/// Platform bridge abstraction so [MobileAgentExecutor] is 100% unit-testable
/// without Android platform channels.
abstract class MobileAgentPlatformAdapter {
  Future<MobileAgentTiers> queryTiers();
  Future<Map<String, dynamic>> executeNativeTool(
    String tool,
    Map<String, dynamic> args,
  );
  Future<void> setForegroundServiceActive(bool active, {String statusText = ''});
  Future<void> showBackgroundConfirmPrompt(MobileAgentApprovalRequest req);
  Future<void> dismissBackgroundConfirmPrompt(String confirmId);
  Future<void> updateFloatingPill({
    required bool visible,
    required String statusText,
    required bool paused,
  });
}

class NativeMobileAgentPlatformAdapter implements MobileAgentPlatformAdapter {
  const NativeMobileAgentPlatformAdapter();

  @override
  Future<MobileAgentTiers> queryTiers() async {
    final map = await NativeBridge.mobileAgentGetCapabilities();
    return MobileAgentTiers.fromMap(map);
  }

  @override
  Future<Map<String, dynamic>> executeNativeTool(
    String tool,
    Map<String, dynamic> args,
  ) {
    return NativeBridge.mobileAgentExecuteTool(tool, args);
  }

  @override
  Future<void> setForegroundServiceActive(
    bool active, {
    String statusText = '',
  }) {
    return NativeBridge.mobileAgentSetForegroundService(
      active: active,
      statusText: statusText,
    );
  }

  @override
  Future<void> showBackgroundConfirmPrompt(MobileAgentApprovalRequest req) {
    return NativeBridge.mobileAgentShowConfirmPrompt(
      confirmId: req.confirmId,
      tool: req.tool,
      summary: req.summary,
      detail: req.detail,
      timeoutMs: req.timeoutMs,
    );
  }

  @override
  Future<void> dismissBackgroundConfirmPrompt(String confirmId) {
    return NativeBridge.mobileAgentDismissConfirmPrompt(confirmId);
  }

  @override
  Future<void> updateFloatingPill({
    required bool visible,
    required String statusText,
    required bool paused,
  }) {
    return NativeBridge.mobileAgentSetFloatingPill(
      visible: visible,
      statusText: statusText,
      paused: paused,
    );
  }
}

class _PendingApproval {
  final MobileAgentApprovalRequest request;
  final Completer<bool> completer;
  final Timer timer;

  _PendingApproval({
    required this.request,
    required this.completer,
    required this.timer,
  });
}

class MobileAgentExecutor extends ChangeNotifier {
  static const int defaultConfirmTimeoutMs = 25000;
  static const Duration fullModeAutoDowngradeDuration = Duration(minutes: 30);
  static const int maxAuditEntries = 50;

  final StorageService? storage;
  final MobileAgentPlatformAdapter platform;
  final int confirmTimeoutMs;
  final void Function()? onStateChangedForHost;

  MobileAgentBridgeMode _configuredMode = MobileAgentBridgeMode.off;
  bool _isEphemeralSession = false;
  bool _autoDowngradeFull = true;
  bool _paused = false;
  String _pauseReason = '';
  String _activeActionText = '';
  int _activeExecCount = 0;
  bool _sessionConnected = false;
  MobileAgentTiers _tiers = const MobileAgentTiers();
  final List<MobileAgentAuditEntry> _auditLog = [];
  final Map<String, _PendingApproval> _pendingApprovals = {};
  final List<Completer<void>> _writeExecQueueWaiters = [];
  bool _writeExecSlotBusy = false;
  int _lastApprovalDecisionAtMs = 0;
  int _lastAiInteractiveCompletedAtMs = 0;
  Timer? _fullAutoDowngradeTimer;
  int _confirmSeq = 0;

  MobileAgentExecutor({
    this.storage,
    MobileAgentPlatformAdapter? platform,
    this.confirmTimeoutMs = defaultConfirmTimeoutMs,
    this.onStateChangedForHost,
  }) : platform = platform ?? const NativeMobileAgentPlatformAdapter();

  MobileAgentBridgeMode get configuredMode => _configuredMode;
  MobileAgentBridgeMode get effectiveMode =>
      _isEphemeralSession ? MobileAgentBridgeMode.off : _configuredMode;
  bool get isEphemeralSession => _isEphemeralSession;
  bool get autoDowngradeFull => _autoDowngradeFull;
  bool get paused => _paused;
  String get pauseReason => _pauseReason;
  String get activeActionText => _activeActionText;
  int get activeExecCount => _activeExecCount;
  bool get isBusy => _activeExecCount > 0 || _pendingApprovals.isNotEmpty;
  bool get shouldPauseOnExternalInteraction {
    if (_pendingApprovals.isNotEmpty) return false;
    final now = DateTime.now().millisecondsSinceEpoch;
    final recentlyActive =
        _activeExecCount > 0 || (now - _lastAiInteractiveCompletedAtMs) <= 3000;
    if (!recentlyActive) return false;
    final sinceApproval = now - _lastApprovalDecisionAtMs;
    return sinceApproval > 300;
  }
  MobileAgentTiers get tiers => _tiers;
  List<MobileAgentAuditEntry> get auditLog => List.unmodifiable(_auditLog);
  List<MobileAgentApprovalRequest> get pendingApprovals =>
      _pendingApprovals.values.map((e) => e.request).toList(growable: false);
  MobileAgentApprovalRequest? get currentApproval =>
      _pendingApprovals.isEmpty ? null : _pendingApprovals.values.first.request;

  Future<void> loadSettings() async {
    final store = storage;
    if (store != null) {
      final rawMode = await store.getMobileAgentMode();
      _configuredMode = MobileAgentBridgeMode.parse(rawMode);
      _autoDowngradeFull = await store.getMobileAgentAutoDowngradeFull();
      final auditRaw = await store.getMobileAgentAuditJson();
      if (auditRaw != null && auditRaw.isNotEmpty) {
        try {
          final arr = jsonDecode(auditRaw);
          if (arr is List) {
            _auditLog
              ..clear()
              ..addAll(
                arr
                    .whereType<Map>()
                    .map((m) => MobileAgentAuditEntry.fromJson(
                        Map<String, dynamic>.from(m)))
                    .take(maxAuditEntries),
              );
          }
        } catch (_) {}
      }
    }
    await refreshCapabilities();
    _armFullDowngradeTimer();
    notifyListeners();
  }

  Future<MobileAgentTiers> refreshCapabilities() async {
    try {
      _tiers = await platform.queryTiers();
    } catch (_) {}
    if (_sessionConnected) {
      unawaited(_syncNativeBackgroundState());
    }
    notifyListeners();
    return _tiers;
  }

  Future<void> setConfiguredMode(MobileAgentBridgeMode mode) async {
    // Re-audit #6: Ephemeral sessions are strictly read-only on persistent Mobile MCP config.
    if (_isEphemeralSession) {
      return;
    }
    final prevMode = _configuredMode;
    _configuredMode = mode;
    if (mode == MobileAgentBridgeMode.off) {
      _paused = false;
      _pauseReason = '';
      dismissAllPendingApprovals('mode_off');
    } else if (prevMode != mode &&
        (mode == MobileAgentBridgeMode.readonly ||
            prevMode == MobileAgentBridgeMode.confirm)) {
      dismissAllPendingApprovals('mode_changed_${mode.wire}');
    }
    await storage?.setMobileAgentMode(mode.wire);
    _armFullDowngradeTimer();
    await _syncNativeBackgroundState();
    notifyListeners();
    onStateChangedForHost?.call();
  }

  /// Re-posts the active approval request to native notification/overlay when
  /// the in-app stage host loses visibility (modal opened, app paused, PiP).
  void repostCurrentApprovalToNative() {
    final req = currentApproval;
    if (req == null) return;
    final elapsed = DateTime.now().millisecondsSinceEpoch - req.createdAtMs;
    final remain = (req.timeoutMs - elapsed).clamp(1500, req.timeoutMs);
    final refreshed = MobileAgentApprovalRequest(
      confirmId: req.confirmId,
      reqId: req.reqId,
      tool: req.tool,
      summary: req.summary,
      detail: req.detail,
      risk: req.risk,
      createdAtMs: req.createdAtMs,
      timeoutMs: remain,
    );
    unawaited(platform.showBackgroundConfirmPrompt(refreshed));
  }

  Future<void> setAutoDowngradeFull(bool enabled) async {
    if (_isEphemeralSession) return;
    _autoDowngradeFull = enabled;
    await storage?.setMobileAgentAutoDowngradeFull(enabled);
    _armFullDowngradeTimer();
    notifyListeners();
  }

  void setSessionContext({
    required bool connected,
    required bool isEphemeral,
  }) {
    final prevConnected = _sessionConnected;
    final prevEphemeral = _isEphemeralSession;
    _sessionConnected = connected;
    _isEphemeralSession = isEphemeral;
    if (!connected || isEphemeral) {
      dismissAllPendingApprovals(
        isEphemeral ? 'ephemeral_session' : 'session_disconnected',
      );
      _activeActionText = '';
    }
    if (prevEphemeral && !isEphemeral) {
      // Re-audit #6: Re-arm full auto-downgrade timer after leaving an ephemeral session.
      _armFullDowngradeTimer();
    }
    if (prevConnected != connected || prevEphemeral != isEphemeral) {
      unawaited(_syncNativeBackgroundState());
      notifyListeners();
    }
  }

  void setPaused(bool value, {String reason = 'manual'}) {
    if (_paused == value && _pauseReason == (value ? reason : '')) return;
    _paused = value;
    _pauseReason = value ? reason : '';
    if (value) {
      dismissAllPendingApprovals('paused_$reason');
    }
    unawaited(_syncNativeBackgroundState());
    notifyListeners();
    onStateChangedForHost?.call();
  }

  void triggerEmergencyStop({String reason = 'emergency_stop'}) {
    _paused = true;
    _pauseReason = reason;
    _activeActionText = '';
    dismissAllPendingApprovals(reason);
    unawaited(_syncNativeBackgroundState());
    notifyListeners();
    onStateChangedForHost?.call();
  }

  void resolveApproval(String confirmId, bool approved) {
    final pending = _pendingApprovals.remove(confirmId);
    if (pending == null) return;
    _lastApprovalDecisionAtMs = DateTime.now().millisecondsSinceEpoch;
    pending.timer.cancel();
    unawaited(platform.dismissBackgroundConfirmPrompt(confirmId));
    if (!pending.completer.isCompleted) {
      pending.completer.complete(approved);
    }
    notifyListeners();
  }

  void dismissAllPendingApprovals(String reason) {
    if (_writeExecQueueWaiters.isNotEmpty) {
      final waiters = List<Completer<void>>.from(_writeExecQueueWaiters);
      _writeExecQueueWaiters.clear();
      for (final w in waiters) {
        if (!w.isCompleted) w.complete();
      }
    }
    if (_pendingApprovals.isEmpty) return;
    final entries = _pendingApprovals.entries.toList();
    _pendingApprovals.clear();
    for (final entry in entries) {
      entry.value.timer.cancel();
      unawaited(platform.dismissBackgroundConfirmPrompt(entry.key));
      if (!entry.value.completer.isCompleted) {
        entry.value.completer.complete(false);
      }
    }
    notifyListeners();
  }

  Map<String, dynamic> buildHelloPayload({required String deviceLabel}) {
    return {
      'direction': 'host_to_client',
      'executorPlatform': 'android',
      'bridgeMode': effectiveMode.wire,
      'deviceLabel': deviceLabel,
      'paused': _paused,
      'tiers': _tiers.toHelloMap(),
      'tools': kAllMobileAgentTools,
    };
  }

  /// Validates and executes an incoming MCP tool request from the connected PC Host.
  Future<Map<String, dynamic>> executeTool({
    required String reqId,
    required String tool,
    required Map<String, dynamic> args,
    required AgentRpcCancelToken cancelToken,
  }) async {
    final startedAt = DateTime.now().millisecondsSinceEpoch;
    final sanitizedSummary = _summarizeArgs(tool, args);

    try {
      final mode = effectiveMode;
      if (mode == MobileAgentBridgeMode.off) {
        throw AgentRpcException(
          'MOBILE_AGENT_DISABLED',
          _isEphemeralSession
              ? '临时协助会话强制禁用反向手机 AI 通道'
              : '手机端未开启反向 AI 通道（请在 Android 设置页切换为只读/审批/全权模式）',
        );
      }

      final meta = kMobileAgentToolRegistry[tool];
      if (meta == null) {
        throw AgentRpcException('UNKNOWN_TOOL', '不支持的手机 MCP 工具: $tool');
      }

      if (_paused && tool != 'mobile_info') {
        throw AgentRpcException(
          'MOBILE_AGENT_PAUSED',
          '手机端 AI 通道已暂停（原因: ${_pauseReason.isNotEmpty ? _pauseReason : '用户接管'}），请在手机上点击恢复后重试',
        );
      }

      if (meta.requiresWrite && mode == MobileAgentBridgeMode.readonly) {
        throw const AgentRpcException(
          'PERMISSION_DENIED',
          '当前手机端处于「只读模式」，禁止执行写入或界面操控操作',
        );
      }

      // Validate critical arguments before entering write queue or prompting the user.
      _validateToolArgs(tool, args);

      // P0-2: Acquire the serialized write/interactive execution slot BEFORE any async
      // capability refresh so mixed Tier 1 / Tier 2 write calls preserve strict FIFO order
      // and hold the lock across BOTH approval and native execution.
      bool holdsWriteSlot = false;
      if (meta.requiresWrite) {
        final acquired = await _acquireWriteExecSlot(cancelToken);
        if (!acquired) {
          if (cancelToken.isCancelled) {
            throw const AgentRpcException('CANCELLED', '操作已被取消');
          }
          if (effectiveMode == MobileAgentBridgeMode.off) {
            throw const AgentRpcException('MOBILE_AGENT_DISABLED', '手机端已关闭反向 AI 通道');
          }
          if (effectiveMode == MobileAgentBridgeMode.readonly) {
            throw const AgentRpcException('PERMISSION_DENIED', '手机端已切换为只读模式，禁止执行写入或界面操控操作');
          }
          if (_paused) {
            throw const AgentRpcException('MOBILE_AGENT_PAUSED', '手机端 AI 通道已暂停');
          }
          throw const AgentRpcException('CONFIRM_DENIED', '审批队列已中止');
        }
        holdsWriteSlot = true;
      }

      try {
        // Refresh live tier state for Tier 2 tools so newly toggled Accessibility works immediately.
        if (meta.requiresAccessibility || meta.requiresScreenCapture || tool == 'mobile_info') {
          await refreshCapabilities();
        }

        if (meta.requiresAccessibility && !_tiers.accessibility) {
          throw const AgentRpcException(
            'ERR_TIER_DISABLED',
            '手机端尚未开启「AirDesk 无障碍服务」，请在 Android 设置 → 反向 AI 通道 中开启后重试',
          );
        }

        if (meta.requiresScreenCapture && !_tiers.screenCapture) {
          throw const AgentRpcException(
            'ERR_TIER_DISABLED',
            '手机端尚未开启截屏权限（Android 11+ 开启无障碍服务即可零弹窗截屏，低版本需授权 MediaProjection）',
          );
        }
        // Re-check live policy after waiting in the serialized write queue.
        final liveModeBeforeApproval = effectiveMode;
        if (liveModeBeforeApproval == MobileAgentBridgeMode.off) {
          throw const AgentRpcException('MOBILE_AGENT_DISABLED', '手机端已关闭反向 AI 通道');
        }
        if (_paused && tool != 'mobile_info') {
          throw AgentRpcException(
            'MOBILE_AGENT_PAUSED',
            '手机端 AI 通道已暂停（原因: ${_pauseReason.isNotEmpty ? _pauseReason : '用户接管'}），请在手机上点击恢复后重试',
          );
        }
        if (meta.requiresWrite && liveModeBeforeApproval == MobileAgentBridgeMode.readonly) {
          throw const AgentRpcException(
            'PERMISSION_DENIED',
            '当前手机端处于「只读模式」，禁止执行写入或界面操控操作',
          );
        }

        // Interactive approval gate for confirm mode on write/interact tools.
        if (meta.requiresWrite && liveModeBeforeApproval == MobileAgentBridgeMode.confirm) {
          final approved = await _requestApproval(
            reqId: reqId,
            tool: tool,
            summary: sanitizedSummary,
            detail: _formatApprovalDetail(tool, args),
            risk: meta.risk,
            cancelToken: cancelToken,
          );
          if (!approved) {
            _recordAudit(tool, sanitizedSummary, 'denied', startedAt);
            throw const AgentRpcException(
              'CONFIRM_DENIED',
              '手机用户拒绝了本次操作或审批已超时（25秒）',
            );
          }
        }

        // P0-2 & P1-3: Re-verify cancellation, live mode, and pause state AFTER approval.
        if (cancelToken.isCancelled) {
          throw const AgentRpcException('CANCELLED', '操作已被取消');
        }
        final liveModeAfterApproval = effectiveMode;
        if (liveModeAfterApproval == MobileAgentBridgeMode.off) {
          throw const AgentRpcException('MOBILE_AGENT_DISABLED', '手机端已关闭反向 AI 通道');
        }
        if (_paused && tool != 'mobile_info') {
          throw AgentRpcException(
            'MOBILE_AGENT_PAUSED',
            '手机端 AI 通道已暂停（原因: ${_pauseReason.isNotEmpty ? _pauseReason : '用户接管'}），请在手机上点击恢复后重试',
          );
        }
        if (meta.requiresWrite && liveModeAfterApproval == MobileAgentBridgeMode.readonly) {
          throw const AgentRpcException(
            'PERMISSION_DENIED',
            '手机端已切换为只读模式，禁止执行写入或界面操控操作',
          );
        }

        _activeExecCount += 1;
        _activeActionText = _friendlyActionLabel(tool);
        unawaited(_syncNativeBackgroundState());
        notifyListeners();

        try {
          // Re-audit #6: Bound native execution with a hard timeout so a wedged native call
          // can never permanently deadlock _writeExecSlotBusy.
          final nativeResult = await platform
              .executeNativeTool(tool, args)
              .timeout(
                const Duration(seconds: 40),
                onTimeout: () => throw const AgentRpcException(
                  'TIMEOUT',
                  'Android 原生工具执行超时（40秒）',
                ),
              );
          if (nativeResult['ok'] == false) {
            final errCode = (nativeResult['code'] ?? 'EXECUTION_FAILED').toString();
            final errMsg = (nativeResult['error'] ?? 'Android 原生工具执行失败').toString();
            final auditStatus = errCode == 'ERR_SENSITIVE_WINDOW_BLOCKED' ||
                    errCode == 'ERR_SECURE_SURFACE'
                ? 'blocked'
                : 'error';
            _recordAudit(tool, sanitizedSummary, auditStatus, startedAt);
            throw AgentRpcException(errCode, errMsg);
          }

          final Map<String, dynamic> finalResult = tool == 'mobile_info'
              ? {
                  ...nativeResult,
                  'bridgeMode': liveModeAfterApproval.wire,
                  'paused': _paused,
                  'pauseReason': _pauseReason,
                  'tiers': _tiers.toHelloMap(),
                }
              : nativeResult;

          _recordAudit(tool, sanitizedSummary, 'ok', startedAt);
          return finalResult;
        } finally {
          if (meta.requiresAccessibility || meta.requiresWrite) {
            _lastAiInteractiveCompletedAtMs = DateTime.now().millisecondsSinceEpoch;
          }
          _activeExecCount = (_activeExecCount - 1).clamp(0, 999);
          if (_activeExecCount == 0) {
            _activeActionText = '';
          }
          unawaited(_syncNativeBackgroundState());
          notifyListeners();
        }
      } finally {
        if (holdsWriteSlot) {
          _releaseWriteExecSlot();
        }
      }
    } on AgentRpcException catch (e) {
      if (e.code != 'CONFIRM_DENIED' &&
          e.code != 'ERR_SENSITIVE_WINDOW_BLOCKED' &&
          e.code != 'ERR_SECURE_SURFACE') {
        _recordAudit(tool, sanitizedSummary, 'error', startedAt);
      }
      rethrow;
    }
  }

  void _validateToolArgs(String tool, Map<String, dynamic> args) {
    if (tool == 'mobile_open_url') {
      final rawUrl = (args['url'] ?? '').toString().trim();
      final uri = Uri.tryParse(rawUrl);
      if (uri == null ||
          !uri.hasScheme ||
          (uri.scheme.toLowerCase() != 'https' &&
              uri.scheme.toLowerCase() != 'http') ||
          uri.host.isEmpty) {
        throw const AgentRpcException(
          'INVALID_ARGS',
          '仅允许打开有效的 https 或 http 链接（已拦截危险协议）',
        );
      }
    } else if (tool == 'mobile_write_file' || tool == 'mobile_read_file') {
      final relPath = (args['path'] ?? '').toString().trim();
      if (relPath.isEmpty || relPath.contains('..')) {
        throw const AgentRpcException(
          'INVALID_PATH',
          '路径无效或包含非法目录穿越片段',
        );
      }
      if (tool == 'mobile_write_file') {
        if (args['content'] is! String) {
          throw const AgentRpcException('INVALID_ARGS', 'mobile_write_file 缺少字符串参数 content');
        }
        final rawMode = args['mode'];
        if (rawMode != null) {
          final m = rawMode.toString();
          if (m != 'overwrite' && m != 'create_only') {
            throw AgentRpcException(
              'INVALID_ARGS',
              'mobile_write_file.mode 仅支持 overwrite 或 create_only（收到: $m）',
            );
          }
        }
      }
    } else if (tool == 'mobile_notify') {
      final title = (args['title'] ?? '').toString().trim();
      final body = (args['body'] ?? '').toString().trim();
      if (title.isEmpty || body.isEmpty) {
        throw const AgentRpcException(
          'INVALID_ARGS',
          'mobile_notify 需要非空的 title 和 body',
        );
      }
    } else if (tool == 'mobile_input_text') {
      final text = args['text'];
      if (text is! String) {
        throw const AgentRpcException('INVALID_ARGS', 'mobile_input_text 缺少字符串参数 text');
      }
      if (text.length > 16384) {
        throw const AgentRpcException('PAYLOAD_TOO_LARGE', 'mobile_input_text 文本超过 16384 字符上限');
      }
    } else if (tool == 'mobile_tap') {
      final hasNode = (args['nodeId'] ?? '').toString().trim().isNotEmpty;
      final x = args['x'];
      final y = args['y'];
      if (!hasNode && (x is! num || y is! num)) {
        throw const AgentRpcException(
          'INVALID_ARGS',
          'mobile_tap 需要提供 nodeId 或归一化坐标 (x, y)',
        );
      }
    } else if (tool == 'mobile_swipe') {
      for (final k in const ['startX', 'startY', 'endX', 'endY']) {
        if (args[k] is! num) {
          throw AgentRpcException('INVALID_ARGS', 'mobile_swipe 缺少数值参数 $k');
        }
      }
    } else if (tool == 'mobile_key') {
      final key = (args['key'] ?? '').toString();
      if (!const {'BACK', 'HOME', 'RECENTS', 'NOTIFICATIONS'}.contains(key)) {
        throw AgentRpcException('INVALID_ARGS', '不支持的导航键: $key（需为大写 BACK/HOME/RECENTS/NOTIFICATIONS）');
      }
    } else if (tool == 'mobile_launch_app') {
      final pkg = (args['packageName'] ?? '').toString().trim();
      if (pkg.isEmpty || !RegExp(r'^[a-zA-Z0-9._]+$').hasMatch(pkg)) {
        throw const AgentRpcException('INVALID_ARGS', '无效的 Android 包名');
      }
      if (kMobileSensitiveLaunchPackages.contains(pkg)) {
        throw AgentRpcException(
          'ERR_SENSITIVE_WINDOW_BLOCKED',
          '禁止启动高敏系统/权限/密码管理应用: $pkg',
        );
      }
    }
  }

  Future<bool> _acquireWriteExecSlot(AgentRpcCancelToken cancelToken) async {
    while (_writeExecSlotBusy) {
      if (cancelToken.isCancelled ||
          _paused ||
          effectiveMode == MobileAgentBridgeMode.off ||
          effectiveMode == MobileAgentBridgeMode.readonly) {
        return false;
      }
      final waiter = Completer<void>();
      _writeExecQueueWaiters.add(waiter);
      void onQueuedCancel(String _) {
        if (!waiter.isCompleted) waiter.complete();
      }
      cancelToken.addListener(onQueuedCancel);
      try {
        await waiter.future;
      } finally {
        cancelToken.removeListener(onQueuedCancel);
        _writeExecQueueWaiters.remove(waiter);
      }
    }
    if (cancelToken.isCancelled ||
        _paused ||
        effectiveMode == MobileAgentBridgeMode.off ||
        effectiveMode == MobileAgentBridgeMode.readonly) {
      return false;
    }
    _writeExecSlotBusy = true;
    return true;
  }

  void _releaseWriteExecSlot() {
    _writeExecSlotBusy = false;
    if (_writeExecQueueWaiters.isNotEmpty) {
      final next = _writeExecQueueWaiters.removeAt(0);
      if (!next.isCompleted) next.complete();
    }
  }

  Future<bool> _requestApproval({
    required String reqId,
    required String tool,
    required String summary,
    required String detail,
    required String risk,
    required AgentRpcCancelToken cancelToken,
  }) async {
    if (cancelToken.isCancelled ||
        _paused ||
        effectiveMode != MobileAgentBridgeMode.confirm) {
      return false;
    }

    _confirmSeq += 1;
    final confirmId =
        'mcfm_${DateTime.now().millisecondsSinceEpoch}_$_confirmSeq';
    final completer = Completer<bool>();
    final req = MobileAgentApprovalRequest(
      confirmId: confirmId,
      reqId: reqId,
      tool: tool,
      summary: summary,
      detail: detail,
      risk: risk,
      createdAtMs: DateTime.now().millisecondsSinceEpoch,
      timeoutMs: confirmTimeoutMs,
    );

    final timer = Timer(Duration(milliseconds: confirmTimeoutMs), () {
      resolveApproval(confirmId, false);
    });

    _pendingApprovals[confirmId] = _PendingApproval(
      request: req,
      completer: completer,
      timer: timer,
    );

    void onCancel(String _) {
      resolveApproval(confirmId, false);
    }

    cancelToken.addListener(onCancel);
    notifyListeners();
    unawaited(platform.showBackgroundConfirmPrompt(req));

    try {
      return await completer.future;
    } finally {
      cancelToken.removeListener(onCancel);
    }
  }

  void _armFullDowngradeTimer() {
    _fullAutoDowngradeTimer?.cancel();
    _fullAutoDowngradeTimer = null;
    if (_configuredMode == MobileAgentBridgeMode.full && _autoDowngradeFull) {
      _fullAutoDowngradeTimer = Timer(fullModeAutoDowngradeDuration, () {
        if (_configuredMode == MobileAgentBridgeMode.full) {
          unawaited(setConfiguredMode(MobileAgentBridgeMode.confirm));
        }
      });
    }
  }

  Future<void> _syncNativeBackgroundState() async {
    final active = _sessionConnected && effectiveMode != MobileAgentBridgeMode.off;
    final statusText = _paused
        ? 'AirDesk AI 通道已暂停'
        : _activeActionText.isNotEmpty
            ? 'AI 正在执行: $_activeActionText'
            : 'AirDesk 反向 AI 通道就绪 (${effectiveMode.label})';
    try {
      await platform.setForegroundServiceActive(active, statusText: statusText);
      await platform.updateFloatingPill(
        visible: active && (_activeExecCount > 0 || _paused || _tiers.accessibility),
        statusText: statusText,
        paused: _paused,
      );
    } catch (_) {}
  }

  void _recordAudit(String tool, String summary, String outcome, int startedAt) {
    final now = DateTime.now().millisecondsSinceEpoch;
    final entry = MobileAgentAuditEntry(
      tsMs: now,
      tool: tool,
      summary: summary,
      outcome: outcome,
      durationMs: (now - startedAt).clamp(0, 600000),
    );
    _auditLog.insert(0, entry);
    if (_auditLog.length > maxAuditEntries) {
      _auditLog.removeRange(maxAuditEntries, _auditLog.length);
    }
    final store = storage;
    if (store != null) {
      unawaited(
        store.setMobileAgentAuditJson(
          jsonEncode(_auditLog.map((e) => e.toJson()).toList()),
        ),
      );
    }
    notifyListeners();
  }

  String _summarizeArgs(String tool, Map<String, dynamic> args) {
    return switch (tool) {
      'mobile_write_file' =>
        '写入 ${args['path']} (${(args['content'] ?? '').toString().length} 字符)',
      'mobile_read_file' => '读取 ${args['path']}',
      'mobile_list_dir' => '列举目录 ${(args['path'] ?? '/').toString()}',
      'mobile_clipboard_set' =>
        '写入剪贴板 (${(args['text'] ?? '').toString().length} 字符，已脱敏)',
      'mobile_open_url' => '打开链接 ${args['url']}',
      'mobile_notify' => '发送通知 ${args['title']}',
      'mobile_tap' => (args['nodeId'] ?? '').toString().isNotEmpty
          ? '点击控件 ${args['nodeId']}'
          : '点击 (${_fmtCoord(args['x'])}, ${_fmtCoord(args['y'])})',
      'mobile_swipe' =>
        '滑动 (${_fmtCoord(args['startX'])},${_fmtCoord(args['startY'])}) → (${_fmtCoord(args['endX'])},${_fmtCoord(args['endY'])})',
      'mobile_input_text' =>
        '输入文本 (${(args['text'] ?? '').toString().length} 字符，已脱敏)',
      'mobile_key' => '触发系统键 ${args['key']}',
      'mobile_launch_app' => '启动应用 ${args['packageName']}',
      'mobile_screenshot' => '抓取单帧截屏',
      'mobile_ui_tree' => '读取前台控件树',
      'mobile_list_apps' => '列举已安装应用',
      'mobile_info' => '查询设备状态',
      _ => tool,
    };
  }

  String _formatApprovalDetail(String tool, Map<String, dynamic> args) {
    String urlHost() {
      final u = Uri.tryParse((args['url'] ?? '').toString().trim());
      return (u != null && u.host.isNotEmpty) ? '${u.scheme}://${u.host}' : '(链接)';
    }
    return switch (tool) {
      'mobile_write_file' =>
        '目标路径: Download/AirDesk/${args['path']} (${args['mode'] ?? 'overwrite'})\n大小: ${utf8.encode((args['content'] ?? '').toString()).length} 字节（内容已脱敏）',
      'mobile_open_url' => '目标站点: ${urlHost()}',
      'mobile_notify' =>
        '发送本地通知（标题 ${(args['title'] ?? '').toString().length} 字，正文 ${(args['body'] ?? '').toString().length} 字，内容已脱敏）',
      'mobile_tap' => (args['nodeId'] ?? '').toString().isNotEmpty
          ? '目标控件 ID: ${args['nodeId']}${args['longPress'] == true ? ' (长按)' : ''}'
          : '屏幕归一化坐标: (${_fmtCoord(args['x'])}, ${_fmtCoord(args['y'])})${args['longPress'] == true ? ' (长按)' : ''}',
      'mobile_swipe' =>
        '起点 (${_fmtCoord(args['startX'])}, ${_fmtCoord(args['startY'])}) → 终点 (${_fmtCoord(args['endX'])}, ${_fmtCoord(args['endY'])})',
      'mobile_input_text' =>
        '${(args['nodeId'] ?? '').toString().isNotEmpty ? '目标控件 ${args['nodeId']} · ' : ''}输入 ${(args['text'] ?? '').toString().length} 个字符（内容已脱敏）',
      'mobile_launch_app' => '启动包名: ${args['packageName']}',
      'mobile_clipboard_set' =>
        '写入手机剪贴板（${(args['text'] ?? '').toString().length} 字符，内容已脱敏）',
      'mobile_key' => '执行全局按键: ${args['key']}',
      _ => _summarizeArgs(tool, args),
    };
  }

  String _friendlyActionLabel(String tool) {
    return switch (tool) {
      'mobile_tap' => '点击屏幕',
      'mobile_swipe' => '滑动屏幕',
      'mobile_input_text' => '输入文本',
      'mobile_key' => '系统导航键',
      'mobile_screenshot' => '抓取截屏',
      'mobile_ui_tree' => '读取控件树',
      'mobile_launch_app' => '启动应用',
      'mobile_write_file' => '写入文件',
      'mobile_open_url' => '打开链接',
      _ => tool,
    };
  }

  String _fmtCoord(dynamic v) =>
      v is num ? v.toDouble().toStringAsFixed(2) : '?';

  @override
  void dispose() {
    _fullAutoDowngradeTimer?.cancel();
    dismissAllPendingApprovals('disposed');
    super.dispose();
  }
}

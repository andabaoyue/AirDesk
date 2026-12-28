import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:ui' show Offset;
import 'package:flutter/foundation.dart';
import 'package:flutter_webrtc/flutter_webrtc.dart';
import '../models/airdesk_models.dart';
import 'agent_rpc_service.dart';
import 'display_mode_selector.dart';
import 'engines/cruise_cas_shader.dart';
import 'engines/cruise_engine.dart';
import 'engines/mach_engine.dart';
import 'engines/mach_packet.dart';
import 'engines/stream_engine.dart';
import 'file_transfer_manager.dart';
import 'jitter_buffer_guard.dart';
import 'mobile_agent_executor.dart';
import 'native_bridge.dart';
import 'scrypt_helper.dart';
import 'sdp_helper.dart';
import 'storage_service.dart';
import 'tablet_layout.dart';
import 'traffic_meter.dart';

enum SessionPhase {
  idle,
  connectingWs,
  waitingApproval,
  negotiatingRtc,
  connected,
  disconnected,
  error,
}

class _PrevInSnap {
  final double ts;
  final int framesDecoded;
  final double totalDecodeTime;
  final int jbEmit;
  final double jbDelay;
  final double? jbTargetDelay;
  final double? jbMinDelay;

  const _PrevInSnap({
    required this.ts,
    required this.framesDecoded,
    required this.totalDecodeTime,
    required this.jbEmit,
    required this.jbDelay,
    this.jbTargetDelay,
    this.jbMinDelay,
  });
}

/// Returns true when [rawHost] resolves to a zero-cellular local/USB direct target
/// (loopback, RFC1918 private LAN, or link-local), while explicitly excluding
/// Tailscale/CGNAT (100.64.0.0/10, fd7a:115c:a1e0::/48) and public addresses.
bool isZeroCellularDirectHost(String? rawHost) {
  var s = (rawHost ?? '').trim().toLowerCase();
  if (s.isEmpty) return false;
  // Strip optional URL scheme and path
  final schemeIdx = s.indexOf('://');
  if (schemeIdx >= 0) {
    s = s.substring(schemeIdx + 3);
  }
  final slashIdx = s.indexOf('/');
  if (slashIdx >= 0) {
    s = s.substring(0, slashIdx);
  }
  // Unwrap bracketed IPv6 with optional :port, e.g. [::1]:47825
  if (s.startsWith('[')) {
    final endBracket = s.indexOf(']');
    if (endBracket > 1) {
      s = s.substring(1, endBracket);
    }
  } else {
    // Strip :port for IPv4 / hostname (single colon only; preserve IPv6 literals)
    final firstColon = s.indexOf(':');
    final lastColon = s.lastIndexOf(':');
    if (firstColon > 0 && firstColon == lastColon) {
      s = s.substring(0, firstColon);
    }
  }
  // Strip IPv6 zone identifier (e.g. fe80::1%wlan0)
  final pctIdx = s.indexOf('%');
  if (pctIdx >= 0) {
    s = s.substring(0, pctIdx);
  }
  if (s.startsWith('::ffff:')) {
    s = s.substring(7);
  }
  if (s == 'localhost' || s == '::1' || s == '0:0:0:0:0:0:0:1') {
    return true;
  }
  if (s.startsWith('fd7a:115c:a1e0:')) {
    return false;
  }
  if (s.startsWith('fe80:') ||
      s.startsWith('fe9') ||
      s.startsWith('fea') ||
      s.startsWith('feb')) {
    return s.contains(':');
  }
  final parts = s.split('.');
  if (parts.length == 4) {
    final octets = <int>[];
    for (final p in parts) {
      final n = int.tryParse(p);
      if (n == null || n < 0 || n > 255) return false;
      octets.add(n);
    }
    final a = octets[0];
    final b = octets[1];
    if (a == 127) return true; // Loopback / USB adb reverse
    if (a == 10) return true; // RFC1918 10.0.0.0/8
    if (a == 172 && b >= 16 && b <= 31) return true; // RFC1918 172.16.0.0/12
    if (a == 192 && b == 168) return true; // RFC1918 192.168.0.0/16
    if (a == 169 && b == 254) return true; // Link-local / USB RNDIS
    return false;
  }
  return false;
}

String _normalizeHostLiteral(String? rawHost) {
  var s = (rawHost ?? '').trim().toLowerCase();
  if (s.isEmpty) return '';
  final schemeIdx = s.indexOf('://');
  if (schemeIdx >= 0) {
    s = s.substring(schemeIdx + 3);
  }
  final slashIdx = s.indexOf('/');
  if (slashIdx >= 0) {
    s = s.substring(0, slashIdx);
  }
  if (s.startsWith('[')) {
    final endBracket = s.indexOf(']');
    if (endBracket > 1) {
      s = s.substring(1, endBracket);
    }
  } else {
    final firstColon = s.indexOf(':');
    final lastColon = s.lastIndexOf(':');
    if (firstColon > 0 && firstColon == lastColon) {
      s = s.substring(0, firstColon);
    }
  }
  final pctIdx = s.indexOf('%');
  if (pctIdx >= 0) {
    s = s.substring(0, pctIdx);
  }
  if (s.startsWith('::ffff:')) {
    s = s.substring(7);
  }
  return s;
}

/// Returns true when [rawHost] resolves to a loopback address (ADB reverse USB tunnel).
bool isLoopbackDirectHost(String? rawHost) {
  final s = _normalizeHostLiteral(rawHost);
  if (s.isEmpty) return false;
  if (s == 'localhost' || s == '::1' || s == '0:0:0:0:0:0:0:1') return true;
  final parts = s.split('.');
  if (parts.length == 4) {
    for (final p in parts) {
      final n = int.tryParse(p);
      if (n == null || n < 0 || n > 255) return false;
    }
    return int.parse(parts[0]) == 127;
  }
  return false;
}

bool _isPublicNonLocalCandidateAddr(String? rawAddr) {
  final s = _normalizeHostLiteral(rawAddr);
  if (s.isEmpty || s.endsWith('.local')) return false;
  return !isZeroCellularDirectHost(s);
}

bool _isSameIpv6Slash64(String? rawA, String? rawB) {
  final a = _normalizeHostLiteral(rawA);
  final b = _normalizeHostLiteral(rawB);
  if (a.isEmpty || b.isEmpty) return false;
  final ipA = InternetAddress.tryParse(a);
  final ipB = InternetAddress.tryParse(b);
  if (ipA == null ||
      ipB == null ||
      ipA.type != InternetAddressType.IPv6 ||
      ipB.type != InternetAddressType.IPv6) {
    return false;
  }
  final bytesA = ipA.rawAddress;
  final bytesB = ipB.rawAddress;
  if (bytesA.length != 16 || bytesB.length != 16) return false;
  for (var i = 0; i < 8; i++) {
    if (bytesA[i] != bytesB[i]) return false;
  }
  return true;
}

/// Single source of truth for classifying WebRTC traffic into local-free vs WAN/metered.
({String routeLabel, bool isLocalFree}) classifyTrafficRoute({
  required bool isRelaySignaling,
  required bool forceTurnRelay,
  String? activeHostIp,
  String? localCandidateType,
  String? remoteCandidateType,
  String? localCandidateAddr,
  String? remoteCandidateAddr,
}) {
  final lType = (localCandidateType ?? '').trim().toLowerCase();
  final rType = (remoteCandidateType ?? '').trim().toLowerCase();
  final lAddr = (localCandidateAddr ?? '').trim();
  final rAddr = (remoteCandidateAddr ?? '').trim();

  // 1. TURN relay (always WAN)
  if (lType == 'relay' || rType == 'relay') {
    return (routeLabel: 'TURN 中继', isLocalFree: false);
  }

  // 2. Tailscale overlay (always WAN)
  final normLAddr = _normalizeHostLiteral(lAddr);
  final normRAddr = _normalizeHostLiteral(rAddr);
  final normHostIp = _normalizeHostLiteral(activeHostIp);
  if ((normLAddr.isNotEmpty && SdpHelper.isTailscaleAddr(normLAddr)) ||
      (normRAddr.isNotEmpty && SdpHelper.isTailscaleAddr(normRAddr)) ||
      (!isRelaySignaling &&
          normHostIp.isNotEmpty &&
          SdpHelper.isTailscaleAddr(normHostIp))) {
    return (routeLabel: 'Tailscale', isLocalFree: false);
  }

  // 3. Pre-stats initial prediction before the first chosen candidate pair arrives
  if (lType.isEmpty && rType.isEmpty) {
    if (!isRelaySignaling && !forceTurnRelay && isZeroCellularDirectHost(activeHostIp)) {
      return (
        routeLabel: isLoopbackDirectHost(activeHostIp) ? 'USB 直连' : 'LAN 直连',
        isLocalFree: true,
      );
    }
    return (routeLabel: '', isLocalFree: false);
  }

  // 4. NAT traversal / reflexive candidates veto local-free classification
  if (lType == 'srflx' || rType == 'srflx' || lType == 'prflx' || rType == 'prflx') {
    return (routeLabel: isRelaySignaling ? 'P2P 直连' : '公网直连', isLocalFree: false);
  }

  // 5. Public non-.local candidate addresses veto local-free classification,
  //    except when a verified local direct signaling session uses same-/64 IPv6 host-to-host
  //    (e.g. Android 5G hotspot assigning carrier IPv6 /64 prefix to both wlan2 and PC).
  final sameLocalIpv6HostPair = !isRelaySignaling &&
      isZeroCellularDirectHost(activeHostIp) &&
      lType == 'host' &&
      rType == 'host' &&
      _isSameIpv6Slash64(normLAddr, normRAddr);
  if (!sameLocalIpv6HostPair &&
      (_isPublicNonLocalCandidateAddr(lAddr) || _isPublicNonLocalCandidateAddr(rAddr))) {
    return (routeLabel: isRelaySignaling ? 'P2P 直连' : '公网直连', isLocalFree: false);
  }

  // 6. Verified local-free direct connection
  if (!isRelaySignaling && isZeroCellularDirectHost(activeHostIp)) {
    return (
      routeLabel: isLoopbackDirectHost(activeHostIp) ? 'USB 直连' : 'LAN 直连',
      isLocalFree: true,
    );
  }

  // 7. Conservative WAN fallback
  return (routeLabel: isRelaySignaling ? 'P2P 直连' : '公网直连', isLocalFree: false);
}

class WebRtcSessionService extends ChangeNotifier {
  final StorageService storage;
  final RTCVideoRenderer remoteRenderer = RTCVideoRenderer();

  WebSocket? _ws;
  RTCPeerConnection? _pc;
  RTCDataChannel? _reliableDc;
  RTCDataChannel? _unreliableDc;
  RTCDataChannel? _agentDc;
  bool _sessionEphemeral = false;
  String _cachedLocalDeviceLabel = 'Android';
  StreamSubscription<Map<String, dynamic>>? _mobileAgentNativeEventSub;

  late final MobileAgentExecutor mobileAgent = MobileAgentExecutor(
    storage: storage,
    onStateChangedForHost: _broadcastMobileAgentCapabilitiesToHost,
  );

  Timer? _engineSwitchTimer;
  bool hostSupportsMobileAgentBridge = false;

  late final AgentRpcTransport _agentRpc = AgentRpcTransport(
    role: 'android',
    onHello: (msg) {
      // Re-audit #10: Only mark reverse Mobile MCP supported when Host explicitly advertises it.
      if (msg['mobileAgentBridge'] == true) {
        hostSupportsMobileAgentBridge = true;
        notifyListeners();
      }
    },
    onRequest: ({
      required String reqId,
      required String tool,
      required Map<String, dynamic> args,
      required AgentRpcCancelToken cancelToken,
    }) =>
        mobileAgent.executeTool(
      reqId: reqId,
      tool: tool,
      args: args,
      cancelToken: cancelToken,
    ),
    onStateChange: (state, detail) {
      if (state == 'open') {
        mobileAgent.setSessionContext(
          connected: true,
          isEphemeral: _sessionEphemeral,
        );
        unawaited(_sendMobileAgentHello());
      } else if (state == 'closed') {
        // P1-10: Do NOT stop FGS here during transient RTC rebuilds (engine switch / ICE restart).
        // Logical session disconnect is handled explicitly in session:closed and disconnect().
      }
      notifyListeners();
    },
  );

  void _ensureMobileAgentListeners() {
    if (_mobileAgentNativeEventSub != null) return;
    mobileAgent.addListener(notifyListeners);
    unawaited(mobileAgent.loadSettings());
    _mobileAgentNativeEventSub = NativeBridge.mobileAgentEvents.listen((evt) {
      final kind = (evt['event'] ?? '').toString();
      if (kind == 'confirm_decision') {
        final cid = (evt['confirmId'] ?? '').toString();
        final approved = evt['approved'] == true;
        if (cid.isNotEmpty) {
          mobileAgent.resolveApproval(cid, approved);
        }
      } else if (kind == 'emergency_stop') {
        triggerMobileAgentEmergencyStop('native_estop');
      } else if (kind == 'toggle_pause') {
        mobileAgent.setPaused(!mobileAgent.paused, reason: 'floating_pill');
      } else if (kind == 'external_interaction') {
        if (mobileAgent.shouldPauseOnExternalInteraction && !mobileAgent.paused) {
          mobileAgent.setPaused(true, reason: 'physical_touch_override');
          _emitToast('检测到手动操作，已自动暂停电脑 AI 控制');
        }
      } else if (kind == 'capabilities_changed') {
        unawaited(
          mobileAgent
              .refreshCapabilities()
              .then((_) => _broadcastMobileAgentCapabilitiesToHost()),
        );
      }
    });
  }

  bool get mobileAgentChannelOpen =>
      _agentRpc.isOpen && hostSupportsMobileAgentBridge;

  void triggerMobileAgentEmergencyStop([String reason = 'manual_estop']) {
    _agentRpc.cancelAllIncoming(reason);
    mobileAgent.triggerEmergencyStop(reason: reason);
    _emitToast('已紧急熔断电脑 AI 对手机的操控');
  }

  Future<bool> enableOrResumeMobileAgent() async {
    if (mobileAgent.isEphemeralSession) {
      _emitToast('临时协助会话禁止开启反向手机 MCP');
      return false;
    }
    if (_agentRpc.isOpen && !hostSupportsMobileAgentBridge) {
      _emitToast('当前电脑端版本不支持反向手机 MCP，请升级电脑端至 v0.33.0+');
      return false;
    }
    if (mobileAgent.configuredMode == MobileAgentBridgeMode.off) {
      await mobileAgent.setConfiguredMode(MobileAgentBridgeMode.confirm);
    }
    if (mobileAgent.paused) {
      mobileAgent.setPaused(false, reason: 'stage_pill_enable');
    }
    await mobileAgent.refreshCapabilities();
    if (_agentRpc.isOpen && hostSupportsMobileAgentBridge) {
      _broadcastMobileAgentCapabilitiesToHost();
      _emitToast('反向手机 MCP 已开启（${mobileAgent.effectiveMode.label}模式）');
      return true;
    }
    _emitToast('MCP 通道未就绪，请点「重连会话」重建连接');
    return false;
  }

  Future<bool> resyncMobileAgentChannel() async {
    await mobileAgent.refreshCapabilities();
    if (!_agentRpc.isOpen) {
      return false;
    }
    if (!hostSupportsMobileAgentBridge) {
      _emitToast('当前电脑端版本不支持反向手机 MCP，请升级电脑端至 v0.33.0+');
      return false;
    }
    if (mobileAgent.paused && mobileAgent.effectiveMode != MobileAgentBridgeMode.off) {
      mobileAgent.setPaused(false, reason: 'stage_resync');
    }
    _broadcastMobileAgentCapabilitiesToHost();
    _emitToast('已重新同步手机 MCP 状态至电脑 Host');
    return true;
  }

  Future<void> _sendMobileAgentHello() async {
    if (!_agentRpc.isOpen) return;
    await mobileAgent.loadSettings();
    if (!_agentRpc.isOpen) return;
    final payload = mobileAgent.buildHelloPayload(
      deviceLabel: _cachedLocalDeviceLabel,
    );
    await _agentRpc.sendHello(payload).catchError((_) {});
  }

  void _broadcastMobileAgentCapabilitiesToHost() {
    if (!_agentRpc.isOpen) return;
    final payload = mobileAgent.buildHelloPayload(
      deviceLabel: _cachedLocalDeviceLabel,
    );
    unawaited(_agentRpc.sendEvent('capabilities_changed', payload).catchError((_) {}));
    unawaited(_agentRpc.sendHello(payload).catchError((_) {}));
  }

  Map<String, dynamic> _buildJoinCapabilities() => {
        ...decoderCaps.toClientCapabilitiesMap(),
        'mobileAgentBridge': true,
      };

  late final FileTransferManager _fileTransfer = FileTransferManager(
    onToast: _emitToast,
    onNotify: notifyListeners,
  );
  FileTransferProgress? get activeFileTransfer => _fileTransfer.activeFileTransfer;
  List<FileTransferProgress> get recentTransfers => _fileTransfer.recentTransfers;
  bool get fileChannelReady => _fileTransfer.channelReady;

  Timer? _pingTimer;
  Timer? _diagTimer;
  Timer? _wsHeartbeatTimer;
  Timer? _wsPongTimeoutTimer;
  static const int _pointerCoalesceMs = 8;
  Timer? _pointerFlushTimer;
  int _lastPointerSentAtMs = 0;
  String? _pendingPointerType;
  double _pendingRelDx = 0;
  double _pendingRelDy = 0;
  double? _pendingAbsX;
  double? _pendingAbsY;
  double _pendingWhlDx = 0;
  double _pendingWhlDy = 0;
  _PrevInSnap? _prevInSnap;
  int? _prevRxDropped;
  int? _prevRxFreezes;
  DateTime _lastPliSentAt = DateTime.fromMillisecondsSinceEpoch(0);
  final JitterBufferGuard _jbGuard = JitterBufferGuard();
  static const CruiseStreamEngine _cruiseEngine = CruiseStreamEngine();
  static const MachStreamEngine _machEngine = MachStreamEngine();
  EngineMode engineMode = EngineMode.cruise;
  MachConfig machConfig = const MachConfig();
  VideoDecoderCapabilities decoderCaps = const VideoDecoderCapabilities();
  int hostDisplayRefreshHz = 60;
  int? relayMaxBitrateKbps;
  bool engineSwitching = false;
  bool engineSwitchBusyMcp = false;
  EngineMode? pendingEngineSwitchTarget;
  String? machFallbackNotice;
  MachTrafficGuardPrompt? machTrafficGuardPrompt;
  bool _machTrafficGuardDismissed = false;
  bool _decoderCapsLoaded = false;
  bool _forceTurnRelay = false;
  List<Map<String, dynamic>> _lastResolvedIceServers = const [];
  bool _hasTurnServer = false;

  @visibleForTesting
  static Map<String, dynamic> buildEngineSwitchPayload({
    required EngineMode targetMode,
    bool force = false,
    MachConfig? machConfig,
  }) {
    return {
      'type': 'session:engine_switch',
      'engineMode': serializeEngineMode(targetMode),
      if (force) 'force': true,
      if (targetMode == EngineMode.mach && machConfig != null)
        'machConfig': machConfig.toJson(),
    };
  }

  AndroidStreamEngine get activeEngine =>
      engineMode == EngineMode.mach ? _machEngine : _cruiseEngine;

  MachEffectiveCaps? get currentMachCaps => activeEngine.resolveEffectiveCaps(
        machConfig: machConfig,
        decoderCaps: decoderCaps,
        hostRefreshRateHz: hostDisplayRefreshHz,
        relayMaxBitrateKbps: relayMaxBitrateKbps,
      );

  HostVideoEncoders? hostVideoEncoders;
  String remoteHostPlatform = '';
  Map<String, dynamic>? hostMachNative;
  final TrafficMeter _trafficMeter = TrafficMeter();
  bool _currentTrafficLocalFree = false;
  bool get isCurrentTrafficLocalFree => _currentTrafficLocalFree;
  int get sessionRxBytes => _trafficMeter.rxBytes;
  int get sessionTxBytes => _trafficMeter.txBytes;
  int get sessionTotalTrafficBytes => _trafficMeter.totalBytes;
  int get sessionWanTrafficBytes => _trafficMeter.wanTotalBytes;
  int get sessionLocalTrafficBytes => _trafficMeter.localTotalBytes;
  double get currentRxBytesPerSec => _trafficMeter.rxBytesPerSec;
  double get currentTxBytesPerSec => _trafficMeter.txBytesPerSec;

  Future<void> _flushTrafficSession() async {
    final rec = _trafficMeter.finishSession();
    if (rec != null) {
      await storage.recordTrafficSession(rec);
    }
  }
  int? machNativeTextureId;
  int machNativeWidth = 0;
  int machNativeHeight = 0;
  String machActivePipeline = 'mach_webrtc';
  String machActiveChroma = '420';
  int machActiveBitDepth = 8;
  String machActiveFallbackReason = '';
  RTCDataChannel? _machVideoDc;
  MachFrameReassembler? _machReassembler;
  Timer? _machFirstFrameTimer;
  bool _machFirstFrameReceived = false;
  Timer? _machFirstFramePliRetryTimer;
  int _machDiagPrevAtMs = 0;
  int _machDiagPrevDecodedFrames = 0;
  int _machDiagPrevBytesRx = 0;
  StreamSubscription<Map<String, dynamic>>? _machNativeEventSub;

  String get machPipelineBadgeLabel {
    if (machActivePipeline != 'mach_native') {
      return 'Mach WebRTC (4:2:0)';
    }
    final chroma = machActiveChroma == '444' ? '4:4:4' : '4:2:0';
    return machActiveBitDepth == 10
        ? 'Mach Native ($chroma · 10-bit)'
        : 'Mach Native ($chroma)';
  }

  void requestMachPli(String reason) {
    sendReliable({'t': 'video:pli', 'reason': reason});
  }

  void _ensureMachNativeEventSub() {
    if (_machNativeEventSub != null) return;
    try {
      _machNativeEventSub = NativeBridge.appIntents.listen((evt) {
        final kind = evt['kind']?.toString() ?? '';
        if (kind == 'mach_surface_recreated') {
          if (machActivePipeline == 'mach_native') {
            requestMachPli('surface_recreated');
          }
        } else if (kind == 'mach_request_pli') {
          if (machActivePipeline == 'mach_native') {
            requestMachPli(evt['reason']?.toString() ?? 'decoder_pli');
          }
        } else if (kind == 'mach_format_changed') {
          if (machActivePipeline == 'mach_native') {
            final w = (evt['width'] as num?)?.toInt() ?? 0;
            final h = (evt['height'] as num?)?.toInt() ?? 0;
            if (w > 0 && h > 0 && (w != machNativeWidth || h != machNativeHeight)) {
              machNativeWidth = w;
              machNativeHeight = h;
              notifyListeners();
            }
          }
        } else if (kind == 'mach_decoder_error') {
          if (machActivePipeline == 'mach_native') {
            _deactivateMachNative('android_decoder_error', notifyHost: true);
          }
        }
      }, onError: (_) {});
    } catch (_) {}
  }

  void _deactivateMachNative(String reason, {bool notifyHost = false}) {
    _machFirstFrameTimer?.cancel();
    _machFirstFrameTimer = null;
    _machFirstFramePliRetryTimer?.cancel();
    _machFirstFramePliRetryTimer = null;
    _machFirstFrameReceived = false;
    _machDiagPrevAtMs = 0;
    _machDiagPrevDecodedFrames = 0;
    _machDiagPrevBytesRx = 0;
    final wasActive = machActivePipeline == 'mach_native' || machNativeTextureId != null;
    _machReassembler?.reset();
    _machReassembler = null;
    final dc = _machVideoDc;
    _machVideoDc = null;
    if (dc != null) {
      unawaited(dc.close().catchError((_) {}));
    }
    if (wasActive) {
      unawaited(NativeBridge.machDecoderStop());
    }
    machNativeTextureId = null;
    machNativeWidth = 0;
    machNativeHeight = 0;
    machActivePipeline = 'mach_webrtc';
    machActiveChroma = '420';
    machActiveBitDepth = 8;
    machActiveFallbackReason =
        (reason == 'rtc_cleanup' || reason.isEmpty) ? '' : reason;
    if (notifyHost && wasActive) {
      sendReliable({
        't': 'mach:fallback',
        'reason': reason.isNotEmpty ? reason : 'android_fallback',
        'fromPipeline': 'mach_native',
        'toPipeline': 'mach_webrtc',
      });
    }
    notifyListeners();
  }

  Future<void> _activateMachNativeFromConfig(Map<String, dynamic> d) async {
    final myGen = _rtcGen;
    _ensureMachNativeEventSub();
    final codec = (d['codec'] ?? 'hevc').toString();
    final chroma = d['chroma']?.toString() == '444' ? '444' : '420';
    final bitDepth = (d['bitDepth'] as num?)?.toInt() == 10 ? 10 : 8;
    final txW = telemetry.txW;
    final txH = telemetry.txH;
    final fallbackW = (txW != null && txW > 0) ? txW : 1920;
    final fallbackH = (txH != null && txH > 0) ? txH : 1080;
    final width = (d['width'] as num?)?.toInt() ?? fallbackW;
    final height = (d['height'] as num?)?.toInt() ?? fallbackH;
    final texId = await NativeBridge.machDecoderStart(
      codec: codec,
      width: width,
      height: height,
    );
    if (_manualDisconnect || myGen != _rtcGen || engineMode != EngineMode.mach) {
      if (texId != null) {
        unawaited(NativeBridge.machDecoderStop());
      }
      return;
    }
    if (texId == null) {
      _deactivateMachNative('android_decoder_start_failed', notifyHost: true);
      return;
    }
    machNativeTextureId = texId;
    machNativeWidth = width;
    machNativeHeight = height;
    machActivePipeline = 'mach_native';
    machActiveChroma = chroma;
    machActiveBitDepth = bitDepth;
    machActiveFallbackReason = '';
    _machFirstFrameReceived = false;
    _machFirstFrameTimer?.cancel();
    _machFirstFramePliRetryTimer?.cancel();
    _machDiagPrevAtMs = 0;
    _machDiagPrevDecodedFrames = 0;
    _machDiagPrevBytesRx = 0;
    // B5-5: Request initial IDR immediately after decoder activation and retry once at 300ms; relax timeout to 5s.
    requestMachPli('mach_config_ready');
    _machFirstFramePliRetryTimer = Timer(const Duration(milliseconds: 300), () {
      _machFirstFramePliRetryTimer = null;
      if (machActivePipeline == 'mach_native' && !_machFirstFrameReceived) {
        requestMachPli('mach_config_retry');
      }
    });
    _machFirstFrameTimer = Timer(const Duration(seconds: 5), () {
      if (machActivePipeline == 'mach_native' && !_machFirstFrameReceived) {
        _deactivateMachNative('first_frame_timeout', notifyHost: true);
      }
    });
    notifyListeners();
  }
  CruiseCasLevel cruiseCasLevel = CruiseCasLevel.off;
  bool cruiseSmartHevcEnabled = false;
  bool cruiseRuntimeHevcBlocked = false;
  bool _codecFallbackInFlight = false;

  CruiseCodecDecision resolveCruiseCodecDecision() {
    return CruiseStreamEngine.resolveSmartCodec(
      smartHevcEnabled: cruiseSmartHevcEnabled,
      hostEncoders: hostVideoEncoders,
      clientDecoders: decoderCaps,
      runtimeHevcBlocked: cruiseRuntimeHevcBlocked,
    );
  }

  Future<void> setCruiseCasLevel(CruiseCasLevel level) async {
    cruiseCasLevel = level;
    await storage.setCruiseCasLevelWire(level.wireValue);
    notifyListeners();
  }

  Future<void> setCruiseSmartHevcEnabled(bool enabled) async {
    if (!enabled && !cruiseSmartHevcEnabled) return;
    if (enabled && cruiseSmartHevcEnabled && !cruiseRuntimeHevcBlocked) return;
    cruiseSmartHevcEnabled = enabled;
    if (enabled) {
      cruiseRuntimeHevcBlocked = false;
    }
    await storage.setCruiseSmartHevcEnabled(enabled);
    notifyListeners();
    if (engineMode == EngineMode.cruise && phase == SessionPhase.connected) {
      final decision = resolveCruiseCodecDecision();
      if (enabled && !decision.preferHevc) {
        _emitToast('当前设备不支持双端 HEVC 硬编/硬解，保持 H.264');
        return;
      }
      final ok = await renegotiateCruiseCodec(
        preferHevc: decision.preferHevc,
        toastMessage: decision.preferHevc ? '已切换至 HEVC 省流硬编' : '已切换至 H.264 通用硬编',
      );
      if (!ok) {
        _emitToast(
          decision.preferHevc ? '已开启 HEVC 优先，重连后生效' : '已切换为 H.264 通用硬编，重连后生效',
        );
      }
    }
  }

  /// Bidirectional in-place Cruise codec renegotiation (H.264 <-> HEVC).
  Future<bool> renegotiateCruiseCodec({
    required bool preferHevc,
    String? toastMessage,
  }) async {
    if (engineMode != EngineMode.cruise) return false;
    if (_codecFallbackInFlight) return false;
    final targetPc = _pc;
    final ws = _ws;
    if (targetPc == null ||
        ws == null ||
        ws.readyState != WebSocket.open ||
        targetPc.signalingState != RTCSignalingState.RTCSignalingStateStable) {
      return false;
    }
    _codecFallbackInFlight = true;
    final myRtcGen = _rtcGen;
    try {
      final offer = await targetPc.createOffer();
      if (_manualDisconnect || _rtcGen != myRtcGen || _pc != targetPc) return false;
      final preferredSdp = activeEngine.patchOfferSdp(
        offer.sdp ?? '',
        cruisePreferHevc: preferHevc,
        machConfig: machConfig,
        decoderCaps: decoderCaps,
        hostRefreshRateHz: hostDisplayRefreshHz,
        relayMaxBitrateKbps: relayMaxBitrateKbps,
      );
      final finalOffer = RTCSessionDescription(preferredSdp, offer.type);
      await targetPc.setLocalDescription(finalOffer);
      if (_manualDisconnect || _rtcGen != myRtcGen || _pc != targetPc) return false;
      _sendWs({'type': 'rtc:offer', 'sdp': finalOffer.sdp, 'renegotiate': true});
      if (toastMessage != null && toastMessage.isNotEmpty) {
        _emitToast(toastMessage);
      }
      return true;
    } catch (_) {
      try {
        if (targetPc.signalingState == RTCSignalingState.RTCSignalingStateHaveLocalOffer) {
          await targetPc.setLocalDescription(RTCSessionDescription('', 'rollback'));
        }
      } catch (_) {}
      return false;
    } finally {
      _codecFallbackInFlight = false;
    }
  }

  /// Dedicated in-place H.264 fallback renegotiation for Cruise HEVC overload/runaway.
  /// Guarded by [cruiseRuntimeHevcBlocked] + [_codecFallbackInFlight] dual lock.
  Future<bool> renegotiateCruiseCodecFallback({
    String reason = 'hevc_sw_or_overload',
  }) async {
    if (engineMode != EngineMode.cruise) return false;
    if (cruiseRuntimeHevcBlocked || _codecFallbackInFlight) return false;
    final toast = reason == 'hevc_bitrate_runaway'
        ? '主机 HEVC 码率/缩放失控，已自动回退 H.264 硬编'
        : '主机 HEVC 编码负载过高，已自动回退 H.264 硬编';
    final ok = await renegotiateCruiseCodec(preferHevc: false, toastMessage: toast);
    if (ok) {
      cruiseRuntimeHevcBlocked = true;
      notifyListeners();
    }
    return ok;
  }

  Future<void> refreshEnginePreferences({bool probeHardware = true}) async {
    engineMode = await storage.getEngineMode();
    machConfig = await storage.getMachConfig(
      isTablet: AirDeskLayoutMetrics.isCurrentDeviceTablet(),
    );
    cruiseCasLevel = CruiseCasLevel.fromWire(await storage.getCruiseCasLevelWire());
    cruiseSmartHevcEnabled = await storage.getCruiseSmartHevcEnabled();
    if (probeHardware && !_decoderCapsLoaded) {
      decoderCaps = await NativeBridge.getVideoDecoderCapabilities();
      _decoderCapsLoaded = true;
    }
    machFallbackNotice = currentMachCaps?.fallbackReason;
    notifyListeners();
  }

  Future<void> setLocalEngineMode(EngineMode target) async {
    if (engineMode == target) return;
    engineMode = target;
    await storage.setEngineMode(target);
    machFallbackNotice = currentMachCaps?.fallbackReason;
    notifyListeners();
  }

  Future<void> switchEngineMode(EngineMode target, {bool force = false}) async {
    final wsOpen = _ws != null &&
        _ws!.readyState == WebSocket.open &&
        phase != SessionPhase.idle &&
        phase != SessionPhase.disconnected;
    if (!wsOpen) {
      pendingEngineSwitchTarget = null;
      await setLocalEngineMode(target);
      return;
    }
    pendingEngineSwitchTarget = target;
    engineSwitching = true;
    engineSwitchBusyMcp = false;
    _engineSwitchTimer?.cancel();
    _engineSwitchTimer = Timer(const Duration(seconds: 8), () {
      if (!engineSwitching) return;
      engineSwitching = false;
      pendingEngineSwitchTarget = null;
      engineSwitchBusyMcp = false;
      _emitToast('引擎切换超时，已恢复原模式');
      notifyListeners();
    });
    notifyListeners();
    _sendWs(
      buildEngineSwitchPayload(
        targetMode: target,
        force: force,
        machConfig: target == EngineMode.mach ? machConfig : null,
      ),
    );
  }

  Future<void> updateMachConfig(
    MachConfig next, {
    bool rebuildIfCodecChanged = true,
  }) async {
    final prevCodec = machConfig.codecPreference;
    final prevPipeline = machConfig.pipelinePreference;
    machConfig = next;
    await storage.setMachConfig(next);
    machFallbackNotice = currentMachCaps?.fallbackReason;
    final wsOpen = _ws != null && _ws!.readyState == WebSocket.open;
    if (engineMode == EngineMode.mach &&
        phase == SessionPhase.connected &&
        wsOpen) {
      if (prevPipeline != next.pipelinePreference) {
        if (next.pipelinePreference == 'webrtc_only') {
          _deactivateMachNative('user_webrtc_only', notifyHost: true);
          return;
        }
        await switchEngineMode(EngineMode.mach, force: false);
        return;
      }
      if (rebuildIfCodecChanged && prevCodec != next.codecPreference) {
        await switchEngineMode(EngineMode.mach, force: false);
        return;
      }
      await sendActiveEnginePolicy();
    }
    notifyListeners();
  }

  Future<void> sendActiveEnginePolicy() async {
    if (engineMode == EngineMode.mach) {
      final caps = currentMachCaps;
      machFallbackNotice = caps?.fallbackReason;
      sendReliable(
        activeEngine.buildPolicyPayload(
          cruisePreset: ScenePreset.officeClear,
          machConfig: machConfig,
          decoderCaps: decoderCaps,
          hostRefreshRateHz: hostDisplayRefreshHz,
          relayMaxBitrateKbps: relayMaxBitrateKbps,
        ),
      );
      if (caps?.fallbackReason != null && caps!.fallbackReason!.isNotEmpty) {
        _emitToast(caps.fallbackReason!);
      }
      notifyListeners();
      return;
    }
    final preset = await storage.getScenePreset();
    sendReliable(
      activeEngine.buildPolicyPayload(
        cruisePreset: preset,
        machConfig: machConfig,
        decoderCaps: decoderCaps,
        hostRefreshRateHz: hostDisplayRefreshHz,
        relayMaxBitrateKbps: relayMaxBitrateKbps,
      ),
    );
  }

  Future<void> _evaluateMachTrafficGuard({bool routeIsRelay = false}) async {
    if (engineMode != EngineMode.mach ||
        _machTrafficGuardDismissed ||
        machTrafficGuardPrompt != null) {
      return;
    }
    final guardEnabled = await storage.getMachTrafficGuardEnabled();
    if (!guardEnabled) return;
    final isCellular = await NativeBridge.isOnCellularNetwork();
    final isRelaySignaling = (_activeSignalingUrl?.trim() ?? '').isNotEmpty;
    final exemptCellular =
        !routeIsRelay && !isRelaySignaling && isZeroCellularDirectHost(_activeHostIp);
    final effectiveCellular = exemptCellular ? false : isCellular;
    if (!effectiveCellular && !routeIsRelay) return;
    final kbps = currentMachCaps?.maxBitrateKbps ?? machConfig.maxBitrateKbps;
    final estMbPerMin = ((kbps * 60) / 8000).round().clamp(30, 999);
    final reasonLabel = effectiveCellular && routeIsRelay
        ? '移动蜂窝网络 + TURN 中继'
        : (effectiveCellular ? '移动蜂窝网络 (4G/5G)' : '公网 TURN 中继');
    machTrafficGuardPrompt = MachTrafficGuardPrompt(
      estimatedMbPerMin: estMbPerMin,
      reasonLabel: reasonLabel,
      isCellular: effectiveCellular,
      isRelay: routeIsRelay,
    );
    notifyListeners();
  }

  void dismissMachTrafficGuard({bool suppressForSession = true}) {
    machTrafficGuardPrompt = null;
    if (suppressForSession) {
      _machTrafficGuardDismissed = true;
    }
    notifyListeners();
  }

  Future<void> applyMachRelayCap20M() async {
    dismissMachTrafficGuard(suppressForSession: true);
    await updateMachConfig(
      machConfig.copyWith(maxBitrateKbps: 20000),
      rebuildIfCodecChanged: false,
    );
  }
  bool _allowOverlayTun = false;
  final List<RTCIceCandidate> _pendingRemoteIce = [];
  MediaStream? _fallbackRemoteStream;
  MediaStreamTrack? _remoteAudioTrack;

  final ValueNotifier<Offset?> remoteCursorNorm = ValueNotifier<Offset?>(null);

  bool _rendererInitialized = false;
  bool _manualDisconnect = false;
  int _wsGen = 0;
  int _rtcGen = 0;
  String? _activeHostIp;
  int _activeHostPort = 47820;
  String? _activeSignalingUrl;
  String? _activeHostId;
  String? _activeSessionToken;
  String? _activeCustomIceRaw;
  String? _pendingAuthPassword;
  String? _lastConnectPinCode;
  String? _lastConnectPassword;
  List<String> _lastConnectIceStunUrls = const [];
  RTCIceConnectionState? _lastIceConnectionState;
  Timer? _iceRestartTimer;
  Timer? _iceRestartWatchdogTimer;
  Timer? _wsSilentReconnectTimer;
  Timer? _pendingIceRestartTimer;
  Timer? _hostOfflineRetryTimer;
  int _wsSilentReconnectAttempt = 0;
  bool _wsSilentReconnecting = false;
  bool _pendingIceRestartAfterWs = false;
  int _hostOfflineRetryCount = 0;
  int _iceRestartAttempts = 0;
  bool _iceRestartInFlight = false;
  static const int _maxIceRestartAttempts = 2;
  static const int _maxWsSilentReconnectAttempts = 4;
  static const List<int> _wsSilentReconnectDelaysSec = [1, 2, 4, 8];
  static const Duration _iceDisconnectRestartDelay = Duration(milliseconds: 2000);
  static const Duration _iceRestartWatchdogDelay = Duration(milliseconds: 6000);
  static const Duration _pendingIceRestartWaitDelay = Duration(milliseconds: 8000);

  SessionPhase phase = SessionPhase.idle;
  String statusMessage = '未连接';
  String hostLabel = '';
  bool controlEnabled = false;
  bool hostAudioEnabled = false;
  bool audioMuted = true;
  bool hostInSecureDesktop = false;
  bool hostElevatedConnected = false;
  int? lastRttMs;
  int jbSettingMs = 0;
  int _lastRxAliveAtMs = 0;

  List<RemoteDisplayInfo> displays = [];
  String activeDisplayId = '';
  HostDisplayModesSnapshot? hostDisplayModes;
  HostDisplayModeState hostDisplayModeState = const HostDisplayModeState();
  bool hostDisplayModesLoading = false;
  bool _hasRequestedHostDisplayModes = false;
  int _lastDisplayModesViewerWidth = 0;
  int _lastDisplayModesViewerHeight = 0;
  String _lastModeStateSig = '';
  Timer? _displayModesTimeoutTimer;
  TelemetrySnapshot telemetry = const TelemetrySnapshot();
  PrivacyCurtainState privacyCurtain = const PrivacyCurtainState();

  final StreamController<String> _toastCtrl = StreamController<String>.broadcast();
  final StreamController<String> _clipboardCtrl = StreamController<String>.broadcast();
  Stream<String> get toasts => _toastCtrl.stream;
  Stream<String> get remoteClipboards => _clipboardCtrl.stream;

  WebRtcSessionService(this.storage);

  static bool isOverlayHost(String ip) {
    final clean = ip.trim().toLowerCase();
    return RegExp(r'^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.').hasMatch(clean) ||
        clean.startsWith('fd7a:115c:a1e0:');
  }

  static String normalizeRelayWsUrl(String raw) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty) return '';
    final withScheme = trimmed.contains('://') ? trimmed : 'https://$trimmed';
    final uri = Uri.parse(withScheme);
    final wsScheme = (uri.scheme == 'https' || uri.scheme == 'wss') ? 'wss' : 'ws';
    final hostPart =
        uri.host.contains(':') && !uri.host.startsWith('[') ? '[${uri.host}]' : uri.host;
    final portPart = uri.hasPort ? ':${uri.port}' : '';
    var path = uri.path;
    if (path.isEmpty || path == '/') {
      path = '/ws/signaling';
    } else if (!path.endsWith('/ws/signaling')) {
      path = '${path.replaceFirst(RegExp(r'/+$'), '')}/ws/signaling';
    }
    return '$wsScheme://$hostPart$portPart$path';
  }

  static String tokenKeyForEndpoint({
    String hostIp = '',
    int port = 47820,
    String? signalingUrl,
    String? hostId,
  }) {
    final s = signalingUrl?.trim() ?? '';
    if (s.isNotEmpty) {
      String base;
      try {
        final wsUrl = normalizeRelayWsUrl(s);
        final uri = Uri.parse(wsUrl);
        final effectivePort = uri.hasPort ? uri.port : (uri.scheme == 'wss' ? 443 : 80);
        base = 'relay:${uri.host}:$effectivePort';
      } catch (_) {
        base = 'relay:$s';
      }
      final cleanHostId = hostId?.trim() ?? '';
      return cleanHostId.isNotEmpty ? '$base:$cleanHostId' : base;
    }
    return '$hostIp:$port';
  }

  @visibleForTesting
  static Map<String, dynamic> buildRtcConfig(
    List<Map<String, dynamic>> iceServers, {
    bool forceTurnRelay = false,
  }) {
    final hasTurn = iceServers.any((s) {
      final u = s['urls'];
      if (u is String) {
        return RegExp(r'^turns?:', caseSensitive: false).hasMatch(u.trim());
      }
      if (u is List) {
        return u.any(
          (item) => RegExp(r'^turns?:', caseSensitive: false).hasMatch(item.toString().trim()),
        );
      }
      return false;
    });
    final config = <String, dynamic>{
      'iceServers': iceServers,
      'iceCandidatePoolSize': iceServers.isNotEmpty ? 2 : 0,
      'sdpSemantics': 'unified-plan',
      'bundlePolicy': 'max-bundle',
      'rtcpMuxPolicy': 'require',
    };
    if (forceTurnRelay && hasTurn) {
      config['iceTransportPolicy'] = 'relay';
    }
    return config;
  }

  static List<Map<String, dynamic>> parseIceServers(String? raw) {
    final tokens = (raw ?? '')
        .split(',')
        .map((e) => e.trim())
        .where((e) => e.isNotEmpty);
    final out = <Map<String, dynamic>>[];
    for (final token in tokens) {
      final m = RegExp(r'^(turns?):(.*)$', caseSensitive: false).firstMatch(token);
      if (m != null) {
        final scheme = m.group(1)!.toLowerCase();
        final rest = m.group(2)!;
        final atIdx = rest.lastIndexOf('@');
        if (atIdx > 0) {
          final creds = rest.substring(0, atIdx);
          final colonIdx = creds.indexOf(':');
          if (colonIdx > 0) {
            out.add({
              'urls': '$scheme:${rest.substring(atIdx + 1)}',
              'username': Uri.decodeComponent(creds.substring(0, colonIdx)),
              'credential': Uri.decodeComponent(creds.substring(colonIdx + 1)),
            });
            continue;
          }
        }
      }
      out.add({'urls': token});
    }
    return out;
  }

  Future<void> ensureRendererReady() async {
    if (!_rendererInitialized) {
      await remoteRenderer.initialize();
      _rendererInitialized = true;
    }
  }

  void _emitToast(String msg) {
    if (!_toastCtrl.isClosed) _toastCtrl.add(msg);
  }

  void _setPhase(SessionPhase next, String message) {
    phase = next;
    statusMessage = message;
    notifyListeners();
  }

  @visibleForTesting
  static bool shouldClearSavedTokenOnError(
    String type,
    Map<String, dynamic> msg, {
    required bool hadToken,
  }) {
    if (!hadToken) return false;
    if (type == 'client:rejected') return true;
    if (type != 'error') return false;
    final errCode = (msg['code'] ?? '').toString().trim();
    if (errCode == 'HOST_OFFLINE') return false;
    if (msg['retryable'] == true) return false;
    if (errCode == 'TOKEN_INVALID') return true;
    final reason = (msg['reason'] ?? msg['message'] ?? '').toString();
    return reason.contains('凭证') ||
        reason.contains('过期') ||
        reason.contains('撤销') ||
        reason.contains('拒绝');
  }

  @visibleForTesting
  static bool shouldSkipRtcRebuildOnApproved(
    Map<String, dynamic> msg, {
    required bool hasLivePc,
  }) {
    return msg['reattached'] == true && hasLivePc;
  }

  @visibleForTesting
  static Map<String, dynamic> buildClientJoinPayload({
    required String deviceLabel,
    String platformHint = 'Android App',
    String? pinCode,
    String? sessionToken,
    String? hostId,
    String? authMode,
    bool attachExisting = false,
    EngineMode engineMode = EngineMode.cruise,
    Map<String, dynamic>? clientCapabilities,
  }) {
    final payload = <String, dynamic>{
      'type': 'client:join',
      'protoVersion': 2,
      'deviceLabel': deviceLabel,
      'platformHint': platformHint,
      'engineMode': serializeEngineMode(engineMode),
      if (clientCapabilities != null && clientCapabilities.isNotEmpty)
        'clientCapabilities': clientCapabilities,
    };
    final cleanToken = sessionToken?.trim() ?? '';
    final cleanHostId = hostId?.trim() ?? '';
    if (authMode == 'password') {
      payload['authMode'] = 'password';
      if (cleanHostId.isNotEmpty) {
        payload['hostId'] = cleanHostId;
      }
    } else if (cleanToken.isNotEmpty) {
      payload['sessionToken'] = cleanToken;
      if (cleanHostId.isNotEmpty) {
        payload['hostId'] = cleanHostId;
      }
      if (attachExisting) {
        payload['attachExisting'] = true;
      }
    } else {
      payload['code'] = (pinCode ?? '').replaceAll(RegExp(r'\D'), '');
    }
    return payload;
  }

  static int _parseStrictIntParam(dynamic raw, int defaultValue, String name) {
    if (raw == null) return defaultValue;
    if (raw is int) return raw;
    if (raw is double && raw.isFinite && raw == raw.truncateToDouble()) {
      return raw.toInt();
    }
    throw ArgumentError.value(raw, name, 'scrypt $name must be an integer');
  }

  @visibleForTesting
  static ({int n, int r, int p, int dkLen}) parseAndValidateChallengeKdfParams(
    Map<String, dynamic> msg,
  ) {
    final kdfRaw = msg['kdf'];
    if (kdfRaw != null && kdfRaw.toString() != 'scrypt') {
      throw ArgumentError.value(kdfRaw, 'kdf', 'Unsupported KDF algorithm');
    }
    final n = _parseStrictIntParam(msg['n'], 16384, 'n');
    final r = _parseStrictIntParam(msg['r'], 8, 'r');
    final p = _parseStrictIntParam(msg['p'], 1, 'p');
    final dkLen = _parseStrictIntParam(msg['dkLen'], 32, 'dkLen');
    ScryptHelper.validateScryptParams(n: n, r: r, p: p, dkLen: dkLen);
    return (n: n, r: r, p: p, dkLen: dkLen);
  }

  bool get _hasLiveMediaSession =>
      _pc != null &&
      (phase == SessionPhase.connected ||
          _reliableDc?.state == RTCDataChannelState.RTCDataChannelOpen ||
          _iceRestartInFlight ||
          _pendingIceRestartAfterWs);

  void _startWsHeartbeat(WebSocket sock, int myWsGen) {
    _wsHeartbeatTimer?.cancel();
    _wsHeartbeatTimer = Timer.periodic(const Duration(seconds: 25), (_) {
      if (_ws != sock || _wsGen != myWsGen) return;
      _sendWs({'type': 'ws:ping', 'ts': DateTime.now().millisecondsSinceEpoch});
      _clearWsPongTimeout();
      _wsPongTimeoutTimer = Timer(const Duration(seconds: 10), () {
        _wsPongTimeoutTimer = null;
        if (_ws == sock && _wsGen == myWsGen) {
          try {
            sock.close(4008, 'pong timeout');
          } catch (_) {}
        }
      });
    });
  }

  void _attachRelayOrLanSocket({
    required WebSocket sock,
    required int myWsGen,
    required String cleanHostIp,
    required int port,
    required List<String> iceStunUrls,
    required String tokenKey,
    required String baseRelayKey,
    required bool isRelayMode,
    required String? customIceRaw,
    required bool hadToken,
  }) {
    sock.listen(
      (raw) {
        if (_ws != sock || _wsGen != myWsGen) return;
        _handleWsMessage(
          raw,
          cleanHostIp,
          port,
          iceStunUrls,
          tokenKey: tokenKey,
          baseRelayKey: baseRelayKey,
          isRelayMode: isRelayMode,
          customIceRaw: customIceRaw,
          hadToken: hadToken,
          sock: sock,
          wsGen: myWsGen,
        ).catchError((Object err, StackTrace _) async {
          if (_manualDisconnect || _ws != sock || _wsGen != myWsGen) return;
          await _flushTrafficSession();
          await _cleanupRtc();
          _setPhase(SessionPhase.error, '信令处理异常：$err');
        });
      },
      onError: (err) {
        if (_ws != sock || _wsGen != myWsGen) return;
        _clearWsPongTimeout();
        _wsHeartbeatTimer?.cancel();
        _wsHeartbeatTimer = null;
        _pendingAuthPassword = null;
        if (!_manualDisconnect && _hasLiveMediaSession && _canSilentReconnectWs(isRelayMode)) {
          _ws = null;
          if (!_wsSilentReconnecting) {
            _scheduleWsSilentReconnect();
          }
          return;
        }
        if (!_manualDisconnect) {
          _setPhase(SessionPhase.error, '信令连接异常：$err');
        }
      },
      onDone: () {
        if (_ws != sock || _wsGen != myWsGen) return;
        _clearWsPongTimeout();
        _wsHeartbeatTimer?.cancel();
        _wsHeartbeatTimer = null;
        _pendingAuthPassword = null;
        if (!_manualDisconnect && _hasLiveMediaSession && _canSilentReconnectWs(isRelayMode)) {
          _ws = null;
          if (!_wsSilentReconnecting) {
            _scheduleWsSilentReconnect();
          }
          return;
        }
        if (!_manualDisconnect && phase != SessionPhase.error) {
          unawaited(_flushTrafficSession());
          _cleanupRtc();
          _setPhase(SessionPhase.disconnected, '信令连接已断开');
        }
      },
    );
  }

  bool _canSilentReconnectWs(bool isRelayMode) {
    final token = _activeSessionToken?.trim() ?? '';
    if (token.isEmpty) return false;
    if (isRelayMode) {
      return (_activeSignalingUrl?.trim() ?? '').isNotEmpty &&
          (_activeHostId?.trim() ?? '').isNotEmpty;
    }
    return (_activeHostIp?.trim() ?? '').isNotEmpty && _activeHostPort > 0;
  }

  void _scheduleWsSilentReconnect() {
    if (_manualDisconnect || !_hasLiveMediaSession) {
      _wsSilentReconnecting = false;
      return;
    }
    final relayUrl = _activeSignalingUrl?.trim() ?? '';
    final isRelayMode = relayUrl.isNotEmpty;
    final hostIp = _activeHostIp?.trim() ?? '';
    final hostId = _activeHostId?.trim() ?? '';
    final token = _activeSessionToken?.trim() ?? '';
    final hasEndpoint = isRelayMode
        ? (relayUrl.isNotEmpty && hostId.isNotEmpty)
        : (hostIp.isNotEmpty && _activeHostPort > 0);
    if (!hasEndpoint ||
        token.isEmpty ||
        _wsSilentReconnectAttempt >= _maxWsSilentReconnectAttempts) {
      _wsSilentReconnecting = false;
      _wsSilentReconnectTimer?.cancel();
      _wsSilentReconnectTimer = null;
      _pendingIceRestartAfterWs = false;
      _pendingIceRestartTimer?.cancel();
      _pendingIceRestartTimer = null;
      unawaited(_flushTrafficSession());
      unawaited(_cleanupRtc().then((_) {
        if (!_manualDisconnect) {
          _setPhase(SessionPhase.disconnected, '信令连接已断开');
        }
      }));
      return;
    }

    final delaySec = _wsSilentReconnectDelaysSec[
        _wsSilentReconnectAttempt.clamp(0, _wsSilentReconnectDelaysSec.length - 1)];
    _wsSilentReconnectAttempt += 1;
    _wsSilentReconnecting = true;
    _wsSilentReconnectTimer?.cancel();
    _wsSilentReconnectTimer = Timer(Duration(seconds: delaySec), () async {
      _wsSilentReconnectTimer = null;
      if (_manualDisconnect || !_hasLiveMediaSession) {
        _wsSilentReconnecting = false;
        return;
      }
      final myWsGen = ++_wsGen;
      final baseRelayKey = isRelayMode
          ? tokenKeyForEndpoint(signalingUrl: relayUrl)
          : '$hostIp:$_activeHostPort';
      final tokenKey = isRelayMode
          ? tokenKeyForEndpoint(signalingUrl: relayUrl, hostId: hostId)
          : tokenKeyForEndpoint(hostIp: hostIp, port: _activeHostPort, hostId: hostId);
      try {
        final wsUrl = isRelayMode
            ? normalizeRelayWsUrl(relayUrl)
            : 'ws://$hostIp:$_activeHostPort/ws/signaling';
        final sock = await WebSocket.connect(wsUrl).timeout(const Duration(seconds: 10));
        if (_manualDisconnect || !_hasLiveMediaSession || _wsGen != myWsGen) {
          try {
            await sock.close();
          } catch (_) {}
          return;
        }
        _ws = sock;
        _startWsHeartbeat(sock, myWsGen);
        _attachRelayOrLanSocket(
          sock: sock,
          myWsGen: myWsGen,
          cleanHostIp: isRelayMode ? '' : hostIp,
          port: _activeHostPort,
          iceStunUrls: _lastConnectIceStunUrls,
          tokenKey: tokenKey,
          baseRelayKey: baseRelayKey,
          isRelayMode: isRelayMode,
          customIceRaw: _activeCustomIceRaw,
          hadToken: true,
        );
        final deviceModel = await NativeBridge.getDeviceModelName();
        final deviceLabel = await storage.getDeviceLabel('$deviceModel (APK)');
        _cachedLocalDeviceLabel = deviceLabel;
        _ensureMobileAgentListeners();
        if (_manualDisconnect || _ws != sock || _wsGen != myWsGen) return;
        _sendWs(
          buildClientJoinPayload(
            deviceLabel: deviceLabel,
            sessionToken: token,
            hostId: hostId,
            attachExisting: true,
            engineMode: engineMode,
            clientCapabilities: _buildJoinCapabilities(),
          ),
        );
      } catch (_) {
        if (!_manualDisconnect && _wsGen == myWsGen) {
          _scheduleWsSilentReconnect();
        }
      }
    });
  }

  Future<void> connect({
    String hostIp = '',
    int port = 47820,
    String? signalingUrl,
    String? customIceRaw,
    String? pinCode,
    String? sessionToken,
    String? hostId,
    String? password,
    List<String> iceStunUrls = const [],
    bool resetOfflineRetry = true,
  }) async {
    await ensureRendererReady();
    await disconnect(silent: true, resetOfflineRetry: resetOfflineRetry);

    final relayUrl = signalingUrl?.trim() ?? '';
    final isRelayMode = relayUrl.isNotEmpty;
    final cleanHostIp = hostIp.trim();
    final baseRelayKey = isRelayMode
        ? tokenKeyForEndpoint(signalingUrl: relayUrl)
        : '$cleanHostIp:$port';
    final tokenKey = tokenKeyForEndpoint(
      hostIp: cleanHostIp,
      port: port,
      signalingUrl: isRelayMode ? relayUrl : null,
      hostId: isRelayMode ? hostId : null,
    );

    _manualDisconnect = false;
    if (resetOfflineRetry) {
      _hostOfflineRetryCount = 0;
    }
    final myWsGen = ++_wsGen;
    _activeHostIp = isRelayMode ? null : cleanHostIp;
    _activeHostPort = port;
    _activeSignalingUrl = isRelayMode ? relayUrl : null;
    _activeHostId = hostId?.trim();
    _activeSessionToken = sessionToken?.trim();
    _activeCustomIceRaw = customIceRaw?.trim();
    _pendingAuthPassword = (password != null && password.isNotEmpty) ? password : null;
    _lastConnectPinCode = pinCode;
    _lastConnectPassword = password;
    _lastConnectIceStunUrls = iceStunUrls;

    final isOverlay = !isRelayMode && isOverlayHost(cleanHostIp);

    final allowOverlay = await storage.getAllowOverlayTun();
    await NativeBridge.setAllowOverlayTun(allowOverlay);
    final isPureLan = !isRelayMode && !isOverlay && !cleanHostIp.contains(':');
    await NativeBridge.setLanOnlyNetFilter(isPureLan);

    _setPhase(
      SessionPhase.connectingWs,
      isRelayMode
          ? '正在连接公网信令服务器...'
          : (isOverlay ? '正在通过异地组网直连 $cleanHostIp:$port...' : '正在连接电脑端信令...'),
    );

    final deviceModel = await NativeBridge.getDeviceModelName();
    final deviceLabel = await storage.getDeviceLabel('$deviceModel (APK)');

    String wsUrl;
    late final WebSocket sock;
    try {
      wsUrl = isRelayMode
          ? normalizeRelayWsUrl(relayUrl)
          : 'ws://$cleanHostIp:$port/ws/signaling';
      sock = await WebSocket.connect(wsUrl).timeout(
        Duration(seconds: (isRelayMode || isOverlay) ? 10 : 6),
      );
      if (_manualDisconnect || _wsGen != myWsGen) {
        try {
          await sock.close();
        } catch (_) {}
        return;
      }
      _ws = sock;
    } catch (e) {
      if (_manualDisconnect || _wsGen != myWsGen) return;
      _setPhase(
        SessionPhase.error,
        isRelayMode
            ? '无法连接公网信令 $relayUrl，请确认服务器已启动且电脑端已点“启动串流与配对” ($e)'
            : (isOverlay
                ? '无法连接异地主机 $cleanHostIp:$port，请确认手机与电脑均已登录 Tailscale/ZeroTier 且电脑端已点“启动串流与配对” ($e)'
                : '无法连接 $cleanHostIp:$port，请确认同一热点/Wi-Fi 且电脑端已点“启动串流与配对” ($e)'),
      );
      return;
    }

    if (isRelayMode) {
      _startWsHeartbeat(sock, myWsGen);
    }

    final usePasswordAuth = _pendingAuthPassword != null &&
        _pendingAuthPassword!.isNotEmpty &&
        (!isRelayMode || (hostId != null && hostId.trim().isNotEmpty));

    _attachRelayOrLanSocket(
      sock: sock,
      myWsGen: myWsGen,
      cleanHostIp: cleanHostIp,
      port: port,
      iceStunUrls: iceStunUrls,
      tokenKey: tokenKey,
      baseRelayKey: baseRelayKey,
      isRelayMode: isRelayMode,
      customIceRaw: customIceRaw,
      hadToken: sessionToken != null,
    );

    await refreshEnginePreferences();
    _cachedLocalDeviceLabel = deviceLabel;
    _ensureMobileAgentListeners();
    if (_manualDisconnect || _wsGen != myWsGen) return;
    final joinPayload = buildClientJoinPayload(
      deviceLabel: deviceLabel,
      pinCode: pinCode,
      sessionToken: usePasswordAuth ? null : sessionToken,
      hostId: hostId,
      authMode: usePasswordAuth ? 'password' : null,
      engineMode: engineMode,
      clientCapabilities: _buildJoinCapabilities(),
    );
    _sendWs(joinPayload);
  }

  void _clearWsPongTimeout() {
    _wsPongTimeoutTimer?.cancel();
    _wsPongTimeoutTimer = null;
  }

  void _sendWs(Map<String, dynamic> obj) {
    try {
      _ws?.add(jsonEncode(obj));
    } catch (_) {}
  }

  List<Map<String, dynamic>> _resolveIceServers({
    required bool isRelayMode,
    required List<String> iceStunUrls,
    dynamic serverIceRaw,
    String? customIceRaw,
  }) {
    final merged = <Map<String, dynamic>>[];
    if (serverIceRaw is List) {
      for (final item in serverIceRaw) {
        if (item is Map) {
          merged.add(Map<String, dynamic>.from(item));
        }
      }
    }
    merged.addAll(parseIceServers(customIceRaw));
    for (final u in iceStunUrls) {
      if (u.trim().isNotEmpty) merged.add({'urls': u.trim()});
    }
    if (isRelayMode && merged.isEmpty) {
      return [
        {'urls': 'stun:stun.miwifi.com:3478'},
        {'urls': 'stun:stun.l.google.com:19302'},
      ];
    }
    return merged;
  }

  Future<void> _handleWsMessage(
    dynamic raw,
    String hostIp,
    int port,
    List<String> iceStunUrls, {
    required String tokenKey,
    required String baseRelayKey,
    required bool isRelayMode,
    String? customIceRaw,
    required bool hadToken,
    required WebSocket sock,
    required int wsGen,
  }) async {
    Map<String, dynamic> msg;
    try {
      msg = jsonDecode(raw.toString()) as Map<String, dynamic>;
    } catch (_) {
      return;
    }
    _clearWsPongTimeout();

    final type = (msg['type'] ?? '').toString();
    if (type == 'ws:pong') {
      return;
    } else if (type == 'client:password_challenge') {
      final pw = _pendingAuthPassword;
      _pendingAuthPassword = null;
      final challengeId = (msg['challengeId'] ?? '').toString();
      final nonce = (msg['nonce'] ?? '').toString();
      final saltHex = (msg['salt'] ?? '').toString();
      final chalHostId = (msg['hostId'] ?? _activeHostId ?? '').toString();
      if (pw == null || pw.isEmpty || challengeId.isEmpty || nonce.isEmpty || saltHex.isEmpty) {
        _setPhase(SessionPhase.error, '访问密码验证参数缺失');
        return;
      }
      final ({int n, int r, int p, int dkLen}) kdfParams;
      try {
        kdfParams = parseAndValidateChallengeKdfParams(msg);
      } on ArgumentError {
        _setPhase(SessionPhase.error, '安全验证参数异常');
        return;
      }
      _setPhase(SessionPhase.waitingApproval, '正在进行安全密码验证...');
      final String proof;
      try {
        proof = await ScryptHelper.computeChallengeProofAsync(
          password: pw,
          saltHex: saltHex,
          hostId: chalHostId,
          challengeId: challengeId,
          nonce: nonce,
          n: kdfParams.n,
          r: kdfParams.r,
          p: kdfParams.p,
          dkLen: kdfParams.dkLen,
        );
      } on ArgumentError {
        if (_manualDisconnect || _ws != sock || _wsGen != wsGen) return;
        _setPhase(SessionPhase.error, '安全验证参数异常');
        return;
      } on FormatException {
        if (_manualDisconnect || _ws != sock || _wsGen != wsGen) return;
        _setPhase(SessionPhase.error, '安全验证参数异常');
        return;
      }
      if (_manualDisconnect || _ws != sock || _wsGen != wsGen) return;
      _sendWs({
        'type': 'client:password_response',
        'challengeId': challengeId,
        'proof': proof,
      });
    } else if (type == 'client:waiting_approval') {
      hostLabel = (msg['hostLabel'] ?? (isRelayMode ? '远程电脑' : hostIp)).toString();
      _setPhase(SessionPhase.waitingApproval, '等待电脑审批（可在电脑按 Ctrl+Alt+Y 批准）...');
    } else if (type == 'client:rejected' || type == 'error') {
      _pendingAuthPassword = null;
      if (type == 'error' &&
          msg['code'] == 'HOST_OFFLINE' &&
          msg['retryable'] == true &&
          isRelayMode &&
          !_manualDisconnect &&
          _hostOfflineRetryCount < 2) {
        _hostOfflineRetryCount += 1;
        final delayMs = _hostOfflineRetryCount == 1 ? 1500 : 3000;
        if (_hasLiveMediaSession) {
          _hostOfflineRetryTimer?.cancel();
          _hostOfflineRetryTimer = Timer(Duration(milliseconds: delayMs), () {
            _hostOfflineRetryTimer = null;
            if (_manualDisconnect || !_hasLiveMediaSession) return;
            _scheduleWsSilentReconnect();
          });
          return;
        }
        final retryRelayUrl = _activeSignalingUrl;
        final retryHostId = _activeHostId;
        final retryToken = _activeSessionToken;
        final retryCustomIce = _activeCustomIceRaw;
        final retryPin = _lastConnectPinCode;
        final retryPw = _lastConnectPassword;
        final retryIceStuns = _lastConnectIceStunUrls;
        _setPhase(SessionPhase.connectingWs, '目标电脑正在恢复上线，正在自动重连 ($_hostOfflineRetryCount/2)...');
        _hostOfflineRetryTimer?.cancel();
        _hostOfflineRetryTimer = Timer(Duration(milliseconds: delayMs), () {
          _hostOfflineRetryTimer = null;
          if (_manualDisconnect || retryRelayUrl == null) return;
          unawaited(
            connect(
              signalingUrl: retryRelayUrl,
              customIceRaw: retryCustomIce,
              pinCode: retryPin,
              sessionToken: retryToken,
              hostId: retryHostId,
              password: retryPw,
              iceStunUrls: retryIceStuns,
              resetOfflineRetry: false,
            ),
          );
        });
        return;
      }
      _wsSilentReconnecting = false;
      _wsSilentReconnectTimer?.cancel();
      _wsSilentReconnectTimer = null;
      if (shouldClearSavedTokenOnError(type, msg, hadToken: hadToken)) {
        if (isRelayMode) {
          await storage.removeTokenForRelay(baseRelayKey, hostId: _activeHostId);
          final legacyHostId = await storage.getHostIdForKey(baseRelayKey);
          if (_activeHostId == null || _activeHostId!.isEmpty || legacyHostId == _activeHostId) {
            await storage.removeHostIdForKey(baseRelayKey);
          }
          await storage.removeHostIdForKey(tokenKey);
        } else {
          // Direct connection: clear both the address key and the host-scoped
          // key, otherwise a rejected token stored under host:<hostId> would
          // be picked up again on the next attempt and loop.
          await storage.removeTokenForHost(
            _activeHostIp ?? hostIp,
            _activeHostPort,
            hostId: _activeHostId,
          );
          await storage.removeHostIdForKey(tokenKey);
        }
      }
      if (_hasLiveMediaSession) {
        await _cleanupRtc();
      }
      final reason = (msg['reason'] ?? msg['message'] ?? '连接被拒绝').toString();
      _setPhase(SessionPhase.error, reason);
    } else if (type == 'client:approved') {
      _pendingAuthPassword = null;
      _wsSilentReconnecting = false;
      _wsSilentReconnectAttempt = 0;
      _wsSilentReconnectTimer?.cancel();
      _wsSilentReconnectTimer = null;
      _hostOfflineRetryCount = 0;
      _hostOfflineRetryTimer?.cancel();
      _hostOfflineRetryTimer = null;
      hostLabel = (msg['hostLabel'] ?? (isRelayMode ? '远程电脑' : hostIp)).toString();
      controlEnabled = msg['mode'] == 'full_control';
      _sessionEphemeral = msg['ephemeral'] == true;
      final approvedCaps = msg['capabilities'];
      if (approvedCaps is Map && approvedCaps['mobileAgentBridge'] == true) {
        hostSupportsMobileAgentBridge = true;
      }
      mobileAgent.setSessionContext(
        connected: true,
        isEphemeral: _sessionEphemeral,
      );
      hostAudioEnabled = msg['audioEnabled'] == true;
      audioMuted = !hostAudioEnabled;
      final newToken = (msg['sessionToken'] ?? '').toString();
      final approvedHostId = (msg['hostId'] ?? '').toString().trim();
      if (newToken.isNotEmpty) {
        _activeSessionToken = newToken;
      }
      if (isRelayMode && approvedHostId.isNotEmpty) {
        _activeHostId = approvedHostId;
        final scopedKey = tokenKeyForEndpoint(
          signalingUrl: _activeSignalingUrl,
          hostId: approvedHostId,
        );
        if (newToken.isNotEmpty) {
          await storage.saveTokenForKey(scopedKey, newToken);
        }
        await storage.saveHostIdForKey(baseRelayKey, approvedHostId);
        await storage.saveHostIdForKey(scopedKey, approvedHostId);
      } else if (newToken.isNotEmpty) {
        // Direct connection: also store under host:<hostId> when we know the
        // host identity, so switching between LAN and Tailscale (different
        // addresses, same machine) does not require a new pairing code.
        if (approvedHostId.isNotEmpty && _activeHostId == null) {
          _activeHostId = approvedHostId;
        }
        await storage.saveTokenForHost(
          hostIp,
          port,
          newToken,
          hostId: approvedHostId.isNotEmpty ? approvedHostId : _activeHostId,
        );
      }
      if (!isRelayMode && hostIp.isNotEmpty) {
        await storage.saveRecentHost(hostIp, port, hostLabel);
      }
      final approvedMac = sanitizeMacAddress(msg['macAddress']?.toString());
      final profileHostId = approvedHostId.isNotEmpty ? approvedHostId : (_activeHostId ?? '').trim();
      if (profileHostId.isNotEmpty) {
        await storage.upsertHostProfile(
          SavedHostProfile(
            hostId: profileHostId,
            hostLabel: hostLabel.isNotEmpty ? hostLabel : profileHostId,
            relayUrl: isRelayMode ? (_activeSignalingUrl ?? '') : '',
            lastLanIp: !isRelayMode ? hostIp : '',
            lastLanPort: !isRelayMode ? port : 47820,
            customIceRaw: isRelayMode ? (_activeCustomIceRaw ?? '') : '',
            lastUsedMs: DateTime.now().millisecondsSinceEpoch,
            macAddress: approvedMac,
          ),
        );
      }
      if (shouldSkipRtcRebuildOnApproved(msg, hasLivePc: _pc != null && !_manualDisconnect)) {
        _engineSwitchTimer?.cancel();
        _engineSwitchTimer = null;
        engineSwitching = false;
        pendingEngineSwitchTarget = null;
        engineSwitchBusyMcp = false;
        _remoteAudioTrack?.enabled = !audioMuted;
        _emitToast('信令通道已静默重连，画面保持中');
        notifyListeners();
        final shouldIceRestart = _pendingIceRestartAfterWs ||
            _lastIceConnectionState == RTCIceConnectionState.RTCIceConnectionStateDisconnected ||
            _lastIceConnectionState == RTCIceConnectionState.RTCIceConnectionStateFailed;
        if (shouldIceRestart && _pc != null) {
          _pendingIceRestartAfterWs = false;
          _pendingIceRestartTimer?.cancel();
          _pendingIceRestartTimer = null;
          unawaited(_tryIceRestart(_pc!, _rtcGen, reason: 'ws_reattached'));
        }
        return;
      }
      if (msg['engineMode'] != null) {
        engineMode = parseEngineMode(msg['engineMode']?.toString());
      }
      final rawRelayCap = (msg['relayMaxBitrateKbps'] as num?)?.toInt();
      relayMaxBitrateKbps = (rawRelayCap != null && rawRelayCap > 0) ? rawRelayCap : null;
      final rawHostHz = (msg['hostDisplayFrequency'] as num?)?.toInt();
      if (rawHostHz != null && rawHostHz > 0) {
        hostDisplayRefreshHz = rawHostHz;
      }
      hostVideoEncoders = msg['hostVideoEncoders'] is Map
          ? HostVideoEncoders.fromJson(msg['hostVideoEncoders'])
          : null;
      final rawHostPlat = msg['hostPlatform']?.toString() ?? '';
      remoteHostPlatform =
          (rawHostPlat == 'win32' || rawHostPlat == 'darwin' || rawHostPlat == 'linux')
              ? rawHostPlat
              : '';
      hostMachNative = msg['hostMachNative'] is Map
          ? Map<String, dynamic>.from(msg['hostMachNative'] as Map)
          : null;
      cruiseRuntimeHevcBlocked = false;
      _codecFallbackInFlight = false;
      machFallbackNotice = currentMachCaps?.fallbackReason;
      final iceServers = _resolveIceServers(
        isRelayMode: isRelayMode,
        iceStunUrls: iceStunUrls,
        serverIceRaw: msg['iceServers'],
        customIceRaw: customIceRaw,
      );
      _lastResolvedIceServers = iceServers;
      await _startRtc(iceServers);
    } else if (type == 'session:engine_ready') {
      _engineSwitchTimer?.cancel();
      _engineSwitchTimer = null;
      final ok = msg['ok'] != false;
      final busyMcp = msg['busyMcp'] == true || msg['reason'] == 'busy_mcp';
      if (!ok) {
        engineSwitching = false;
        engineSwitchBusyMcp = busyMcp;
        if (!busyMcp) {
          pendingEngineSwitchTarget = null;
        }
        _emitToast(
          busyMcp
              ? 'AI 代理正在操作桌面，可在确认后强制切换模式'
              : (msg['reason'] ?? '模式切换失败').toString(),
        );
        notifyListeners();
        return;
      }
      engineSwitchBusyMcp = false;
      pendingEngineSwitchTarget = null;
      final nextMode = parseEngineMode(
        (msg['engineMode'] ?? msg['targetMode'])?.toString(),
      );
      engineMode = nextMode;
      await storage.setEngineMode(nextMode);
      final rawHz = (msg['hostDisplayFrequency'] as num?)?.toInt();
      if (rawHz != null && rawHz > 0) {
        hostDisplayRefreshHz = rawHz;
      }
      final rawCap = (msg['relayMaxBitrateKbps'] as num?)?.toInt();
      if (rawCap != null && rawCap > 0) {
        relayMaxBitrateKbps = rawCap;
      }
      if (msg['hostVideoEncoders'] is Map) {
        hostVideoEncoders = HostVideoEncoders.fromJson(msg['hostVideoEncoders']);
      }
      final readyPlat = msg['hostPlatform']?.toString() ?? '';
      if (readyPlat == 'win32' || readyPlat == 'darwin' || readyPlat == 'linux') {
        remoteHostPlatform = readyPlat;
      }
      if (msg['hostMachNative'] is Map) {
        hostMachNative = Map<String, dynamic>.from(msg['hostMachNative'] as Map);
      }
      cruiseRuntimeHevcBlocked = false;
      _codecFallbackInFlight = false;
      machFallbackNotice = currentMachCaps?.fallbackReason;
      await _startRtc(_lastResolvedIceServers);
      engineSwitching = false;
      notifyListeners();
    } else if (type == 'session:signaling_resumed') {
      _hostOfflineRetryCount = 0;
      _hostOfflineRetryTimer?.cancel();
      _hostOfflineRetryTimer = null;
      _emitToast('电脑端信令已恢复');
    } else if (type == 'rtc:answer' && _pc != null) {
      final sdp = (msg['sdp'] ?? '').toString();
      await _pc!.setRemoteDescription(RTCSessionDescription(sdp, 'answer'));
      for (final c in _pendingRemoteIce) {
        await _pc!.addCandidate(c).catchError((_) {});
      }
      _pendingRemoteIce.clear();
    } else if (type == 'rtc:ice' && msg['candidate'] is Map) {
      final cm = msg['candidate'] as Map<String, dynamic>;
      final candStr = (cm['candidate'] ?? '').toString();
      if (SdpHelper.shouldDropIceCandidate(
        candidateStr: candStr,
        isRelayChannel: isRelayMode,
        hasTurnServer: _hasTurnServer,
        allowOverlayTun: _allowOverlayTun,
      )) {
        return;
      }
      final cand = RTCIceCandidate(
        candStr,
        (cm['sdpMid'] ?? '').toString(),
        (cm['sdpMLineIndex'] as num?)?.toInt(),
      );
      if (_pc != null && (await _pc!.getRemoteDescription()) != null) {
        await _pc!.addCandidate(cand).catchError((_) {});
      } else {
        _pendingRemoteIce.add(cand);
      }
    } else if (type == 'session:permission_updated') {
      controlEnabled = msg['controlEnabled'] == true;
      _emitToast(controlEnabled ? '电脑已开启远程操控权限' : '已切换为只读观看模式');
      notifyListeners();
    } else if (type == 'session:closed') {
      final reason = (msg['reason'] ?? '电脑端已关闭共享').toString();
      _engineSwitchTimer?.cancel();
      _engineSwitchTimer = null;
      engineSwitching = false;
      pendingEngineSwitchTarget = null;
      engineSwitchBusyMcp = false;
      await _flushTrafficSession();
      await _cleanupRtc();
      _setPhase(SessionPhase.disconnected, reason);
    }
  }

  Future<void> _applyAndroidMediaAudioMode() async {
    try {
      await Helper.setAndroidAudioConfiguration(AndroidAudioConfiguration.media);
    } catch (_) {}
    await NativeBridge.ensureMediaAudioMode();
  }

  Future<void> _startRtc(
    List<Map<String, dynamic>> iceServers,
  ) async {
    final myRtcGen = ++_rtcGen;
    try {
      // P1-10: Keep logical session & FGS alive while swapping RTC PeerConnection.
      await _cleanupRtc(preserveLogicalSession: true);
      if (_manualDisconnect || _rtcGen != myRtcGen) return;
      _setPhase(SessionPhase.negotiatingRtc, '正在建立超低延迟 WebRTC 视频通道...');

      await _applyAndroidMediaAudioMode();
      if (_manualDisconnect || _rtcGen != myRtcGen) return;

      final forceTurn = await storage.getForceTurnRelay();
      _forceTurnRelay = forceTurn;
      _allowOverlayTun = await storage.getAllowOverlayTun();
      if (_manualDisconnect || _rtcGen != myRtcGen) return;

      _hasTurnServer = iceServers.any((s) {
        final rawUrls = s['urls'];
        if (rawUrls is String) {
          final l = rawUrls.toLowerCase();
          return l.startsWith('turn:') || l.startsWith('turns:');
        }
        if (rawUrls is List) {
          return rawUrls.any((u) {
            final l = u.toString().toLowerCase();
            return l.startsWith('turn:') || l.startsWith('turns:');
          });
        }
        return false;
      });
      final isRelayChan = _activeSignalingUrl != null && _activeSignalingUrl!.isNotEmpty;
      await NativeBridge.setNetworkFilterMode(
        dropTailscaleTunForTurn: isRelayChan && _hasTurnServer,
      );
      if (_manualDisconnect || _rtcGen != myRtcGen) return;

      final config = buildRtcConfig(iceServers, forceTurnRelay: forceTurn);
      final pc = await createPeerConnection(config);
      if (_manualDisconnect || _rtcGen != myRtcGen) {
        try {
          await pc.close();
        } catch (_) {}
        return;
      }
      _pc = pc;

    bool isStale() => _manualDisconnect || _rtcGen != myRtcGen || _pc != pc;

    pc.onIceConnectionState = (state) {
      if (isStale()) return;
      _lastIceConnectionState = state;
      if (state == RTCIceConnectionState.RTCIceConnectionStateConnected ||
          state == RTCIceConnectionState.RTCIceConnectionStateCompleted) {
        _iceRestartTimer?.cancel();
        _iceRestartTimer = null;
        _iceRestartWatchdogTimer?.cancel();
        _iceRestartWatchdogTimer = null;
        _pendingIceRestartAfterWs = false;
        _pendingIceRestartTimer?.cancel();
        _pendingIceRestartTimer = null;
        _iceRestartAttempts = 0;
        _iceRestartInFlight = false;
        if (phase != SessionPhase.connected) {
          final isRelay = _activeSignalingUrl != null && _activeSignalingUrl!.isNotEmpty;
          final overlayConn = !isRelay && _activeHostIp != null && isOverlayHost(_activeHostIp!);
          _setPhase(
            SessionPhase.connected,
            isRelay
                ? '已通过公网中继连上 $hostLabel'
                : (overlayConn ? '已异地直连 $hostLabel' : '已直连 $hostLabel'),
          );
        }
      } else if (state == RTCIceConnectionState.RTCIceConnectionStateDisconnected) {
        _iceRestartTimer?.cancel();
        _iceRestartTimer = Timer(_iceDisconnectRestartDelay, () {
          _iceRestartTimer = null;
          if (!isStale()) {
            unawaited(_tryIceRestart(pc, myRtcGen, reason: 'ice_disconnected'));
          }
        });
      } else if (state == RTCIceConnectionState.RTCIceConnectionStateFailed) {
        _iceRestartTimer?.cancel();
        _iceRestartTimer = null;
        if (!isStale()) {
          unawaited(_tryIceRestart(pc, myRtcGen, reason: 'ice_failed'));
        }
      }
    };

    pc.onTrack = (RTCTrackEvent event) {
      if (isStale()) return;
      if (event.track.kind == 'audio') {
        _remoteAudioTrack = event.track;
        event.track.enabled = !audioMuted;
        unawaited(
          _applyAndroidMediaAudioMode().then((_) async {
            await Future<void>.delayed(const Duration(milliseconds: 300));
            if (!isStale()) {
              await _applyAndroidMediaAudioMode();
            }
          }),
        );
        return;
      }
      if (event.track.kind != 'video') return;
      if (event.streams.isNotEmpty) {
        remoteRenderer.srcObject = event.streams[0];
        notifyListeners();
      } else {
        createLocalMediaStream('airdesk_remote').then((s) async {
          if (isStale()) {
            try {
              await s.dispose();
            } catch (_) {}
            return;
          }
          final prevFallback = _fallbackRemoteStream;
          _fallbackRemoteStream = s;
          if (prevFallback != null && prevFallback != s) {
            try {
              await prevFallback.dispose();
            } catch (_) {}
          }
          s.addTrack(event.track);
          remoteRenderer.srcObject = s;
          notifyListeners();
        });
      }
    };

    pc.onIceCandidate = (RTCIceCandidate candidate) {
      if (isStale()) return;
      final cs = candidate.candidate ?? '';
      final isRelay = _activeSignalingUrl != null && _activeSignalingUrl!.isNotEmpty;
      if (SdpHelper.shouldDropIceCandidate(
        candidateStr: cs,
        isRelayChannel: isRelay,
        hasTurnServer: _hasTurnServer,
        allowOverlayTun: _allowOverlayTun,
      )) {
        return;
      }
      _sendWs({
        'type': 'rtc:ice',
        'candidate': {
          'candidate': candidate.candidate,
          'sdpMid': candidate.sdpMid,
          'sdpMLineIndex': candidate.sdpMLineIndex,
        },
      });
    };

    await pc.addTransceiver(
      kind: RTCRtpMediaType.RTCRtpMediaTypeVideo,
      init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
    );
    if (isStale()) return;
    // Always pre-allocate RecvOnly audio transceiver so audio toggles never recreate RTCPeerConnection
    await pc.addTransceiver(
      kind: RTCRtpMediaType.RTCRtpMediaTypeAudio,
      init: RTCRtpTransceiverInit(direction: TransceiverDirection.RecvOnly),
    );
    if (isStale()) return;

    final reliableDc = await pc.createDataChannel(
      'ctrl-reliable',
      RTCDataChannelInit()..ordered = true,
    );
    if (isStale()) return;
    _reliableDc = reliableDc;

    final unreliableDc = await pc.createDataChannel(
      'input-unreliable',
      RTCDataChannelInit()
        ..ordered = false
        ..maxRetransmits = 0,
    );
    if (isStale()) return;
    _unreliableDc = unreliableDc;

    final fileDc = await pc.createDataChannel(
      'file-transfer',
      RTCDataChannelInit()..ordered = true,
    );
    if (isStale()) return;
    _fileTransfer.attachChannel(fileDc, isStale: isStale);

    final agentDc = await pc.createDataChannel(
      agentRpcDcLabel,
      RTCDataChannelInit()..ordered = true,
    );
    if (isStale()) return;
    _agentDc = agentDc;
    _agentRpc.attachRtcChannel(agentDc);

    final isRelayChanInit = _activeSignalingUrl != null && _activeSignalingUrl!.isNotEmpty;
    final initRoute = classifyTrafficRoute(
      isRelaySignaling: isRelayChanInit,
      forceTurnRelay: _forceTurnRelay,
      activeHostIp: _activeHostIp,
    );
    _currentTrafficLocalFree = initRoute.isLocalFree;
    final effectiveInitRoute =
        telemetry.routeTransport.isNotEmpty ? telemetry.routeTransport : initRoute.routeLabel;

    if (!_trafficMeter.active) {
      _trafficMeter.startSession(
        hostLabel: hostLabel.isNotEmpty ? hostLabel : (_activeHostIp ?? '远程电脑'),
        hostId: _activeHostId ?? '',
        engineMode: engineMode == EngineMode.mach ? 'mach' : 'cruise',
        route: effectiveInitRoute,
      );
    } else {
      _trafficMeter.commitSegment();
      _trafficMeter.updateMeta(
        hostLabel: hostLabel.isNotEmpty ? hostLabel : (_activeHostIp ?? '远程电脑'),
        hostId: _activeHostId ?? '',
        engineMode: engineMode == EngineMode.mach ? 'mach' : 'cruise',
        route: effectiveInitRoute.isNotEmpty ? effectiveInitRoute : null,
      );
    }

    final wantsMachNative = engineMode == EngineMode.mach &&
        hostMachNative?['supported'] == true &&
        machConfig.pipelinePreference != 'webrtc_only';
    if (wantsMachNative) {
      final machDc = await pc.createDataChannel(
        'mach-video',
        RTCDataChannelInit()
          ..ordered = false
          ..maxRetransmits = 1,
      );
      if (isStale()) return;
      _machVideoDc = machDc;
      _machReassembler = MachFrameReassembler(
        pliStormThreshold: 10,
        onFrame: (assembled) {
          if (isStale() || machActivePipeline != 'mach_native') return;
          if (!_machFirstFrameReceived) {
            _machFirstFrameReceived = true;
            _machFirstFrameTimer?.cancel();
            _machFirstFrameTimer = null;
            _machFirstFramePliRetryTimer?.cancel();
            _machFirstFramePliRetryTimer = null;
          }
          if (assembled.width > 0 &&
              assembled.height > 0 &&
              (assembled.width != machNativeWidth || assembled.height != machNativeHeight)) {
            machNativeWidth = assembled.width;
            machNativeHeight = assembled.height;
            notifyListeners();
          }
          unawaited(NativeBridge.sendMachVideoFrame(assembled.toNativeBinaryEnvelope()));
        },
        onRequestPli: (reason, lastFrameId) {
          sendReliable({
            't': 'video:pli',
            'reason': reason,
            'lastFrameId': lastFrameId,
          });
        },
        onPliStorm: (_, reason) {
          _deactivateMachNative('pli_storm_$reason', notifyHost: true);
        },
      );
      machDc.onMessage = (RTCDataChannelMessage message) {
        if (isStale() || !message.isBinary || machActivePipeline != 'mach_native') return;
        _machReassembler?.pushPacket(message.binary);
      };
      machDc.onDataChannelState = (state) {
        if (isStale()) return;
        if (state == RTCDataChannelState.RTCDataChannelClosed &&
            machActivePipeline == 'mach_native') {
          _deactivateMachNative('mach_dc_closed', notifyHost: false);
        }
      };
    }

    reliableDc.onDataChannelState = (state) async {
      if (isStale()) return;
      if (state == RTCDataChannelState.RTCDataChannelOpen) {
        await sendActiveEnginePolicy();
        if (isStale()) return;
        final isRelay = _activeSignalingUrl != null && _activeSignalingUrl!.isNotEmpty;
        final isOverlay = _activeHostIp != null && isOverlayHost(_activeHostIp!);
        if (engineMode == EngineMode.mach) {
          unawaited(_evaluateMachTrafficGuard(routeIsRelay: _forceTurnRelay));
          if (wantsMachNative && _machVideoDc != null) {
            sendReliable(
              const MachStreamEngine().buildMachHelloPayload(
                decoderCaps: decoderCaps,
                machConfig: machConfig,
              ),
            );
          }
        } else {
          final preset = await storage.getScenePreset();
          if (isStale()) return;
          if ((isRelay || isOverlay) && preset.bitrateKbps >= 18000) {
            _emitToast(
              isRelay
                  ? '当前为公网远程连接，如网络波动可在悬浮球切换「异地省流」'
                  : '当前为异地直连，如移动网络波动可在悬浮球切换「异地省流」',
            );
          }
        }
        _collectAndSendRxDiag();
      }
    };

    reliableDc.onMessage = (RTCDataChannelMessage message) {
      if (isStale() || message.isBinary) return;
      _handleDcMessage(message.text);
    };

    unreliableDc.onMessage = (RTCDataChannelMessage message) {
      if (isStale() || message.isBinary) return;
      _handleDcMessage(message.text);
    };

    cruiseSmartHevcEnabled = await storage.getCruiseSmartHevcEnabled();
    final preferHevc = resolveCruiseCodecDecision().preferHevc;
    if (isStale()) return;
    final offer = await pc.createOffer();
    if (isStale()) return;
    final preferredSdp = activeEngine.patchOfferSdp(
      offer.sdp ?? '',
      cruisePreferHevc: preferHevc,
      machConfig: machConfig,
      decoderCaps: decoderCaps,
      hostRefreshRateHz: hostDisplayRefreshHz,
      relayMaxBitrateKbps: relayMaxBitrateKbps,
    );
    machFallbackNotice = currentMachCaps?.fallbackReason;
    final finalOffer = RTCSessionDescription(preferredSdp, offer.type);
    await pc.setLocalDescription(finalOffer);
    if (isStale()) return;

    _sendWs({'type': 'rtc:offer', 'sdp': finalOffer.sdp});

      _pingTimer = Timer.periodic(const Duration(seconds: 1), (_) {
        sendReliable({'t': 'ping', 'ts': DateTime.now().millisecondsSinceEpoch});
      });
      _diagTimer = Timer.periodic(const Duration(seconds: 2), (_) {
        _collectAndSendRxDiag();
      });
    } catch (err) {
      if (_manualDisconnect || _rtcGen != myRtcGen) return;
      await _cleanupRtc();
      _setPhase(SessionPhase.error, '建立 WebRTC 通道失败：$err');
    }
  }

  Future<void> _tryIceRestart(
    RTCPeerConnection targetPc,
    int myRtcGen, {
    required String reason,
  }) async {
    if (_manualDisconnect || _rtcGen != myRtcGen || _pc != targetPc) return;
    if (_iceRestartInFlight) return;

    final wsReady = _ws != null && _ws!.readyState == WebSocket.open;
    if (!wsReady && _wsSilentReconnecting && _iceRestartAttempts < _maxIceRestartAttempts) {
      _pendingIceRestartAfterWs = true;
      _pendingIceRestartTimer ??= Timer(_pendingIceRestartWaitDelay, () {
        _pendingIceRestartTimer = null;
        if (_manualDisconnect || _rtcGen != myRtcGen || _pc != targetPc) return;
        if (_pendingIceRestartAfterWs) {
          _pendingIceRestartAfterWs = false;
          _setPhase(SessionPhase.disconnected, '视频通道中断 ($reason)');
          unawaited(reconnectSaved());
        }
      });
      return;
    }
    if (!wsReady || _iceRestartAttempts >= _maxIceRestartAttempts) {
      _iceRestartWatchdogTimer?.cancel();
      _iceRestartWatchdogTimer = null;
      _setPhase(SessionPhase.disconnected, '视频通道中断 ($reason)');
      if (!_manualDisconnect && (_activeSignalingUrl != null || _activeHostIp != null)) {
        unawaited(reconnectSaved());
      }
      return;
    }

    _iceRestartInFlight = true;
    _iceRestartAttempts += 1;
    try {
      _emitToast('检测到切网/链路波动，正在无缝刷新通道 ($_iceRestartAttempts/$_maxIceRestartAttempts)...');
      cruiseSmartHevcEnabled = await storage.getCruiseSmartHevcEnabled();
      final preferHevc = resolveCruiseCodecDecision().preferHevc;
      if (_manualDisconnect || _rtcGen != myRtcGen || _pc != targetPc) return;
      final offer = await targetPc.createOffer({'iceRestart': true});
      if (_manualDisconnect || _rtcGen != myRtcGen || _pc != targetPc) return;
      final preferredSdp = activeEngine.patchOfferSdp(
        offer.sdp ?? '',
        cruisePreferHevc: preferHevc,
        machConfig: machConfig,
        decoderCaps: decoderCaps,
        hostRefreshRateHz: hostDisplayRefreshHz,
        relayMaxBitrateKbps: relayMaxBitrateKbps,
      );
      final finalOffer = RTCSessionDescription(preferredSdp, offer.type);
      await targetPc.setLocalDescription(finalOffer);
      if (_manualDisconnect || _rtcGen != myRtcGen || _pc != targetPc) return;
      _sendWs({'type': 'rtc:offer', 'sdp': finalOffer.sdp, 'iceRestart': true});

      _iceRestartWatchdogTimer?.cancel();
      _iceRestartWatchdogTimer = Timer(_iceRestartWatchdogDelay, () {
        _iceRestartWatchdogTimer = null;
        if (_manualDisconnect || _rtcGen != myRtcGen || _pc != targetPc) return;
        unawaited(_tryIceRestart(targetPc, myRtcGen, reason: 'ice_restart_timeout'));
      });
    } catch (_) {
      if (!_manualDisconnect && _rtcGen == myRtcGen && _pc == targetPc) {
        _setPhase(SessionPhase.disconnected, '视频通道恢复失败 ($reason)');
        unawaited(reconnectSaved());
      }
    } finally {
      _iceRestartInFlight = false;
    }
  }

  void _handleDcMessage(String text) {
    Map<String, dynamic> d;
    try {
      d = jsonDecode(text) as Map<String, dynamic>;
    } catch (_) {
      return;
    }

    final t = (d['t'] ?? '').toString();
    if (t == 'perm') {
      controlEnabled = d['controlEnabled'] == true;
      _emitToast(controlEnabled ? '已开启操控权' : '已切换为只读');
      notifyListeners();
    } else if (t == 'ui:config') {
      if (d['audioEnabled'] is bool) {
        final nextAudio = d['audioEnabled'] == true;
        if (nextAudio != hostAudioEnabled) {
          hostAudioEnabled = nextAudio;
          audioMuted = !nextAudio;
          _remoteAudioTrack?.enabled = !audioMuted;
          if (hostAudioEnabled) {
            unawaited(_applyAndroidMediaAudioMode());
          }
          _emitToast(
            hostAudioEnabled
                ? '电脑已开启桌面声音'
                : '电脑已关闭桌面声音，已切回纯画面',
          );
          notifyListeners();
        }
      }
    } else if (t == 'pong' && d['ts'] is num) {
      _lastRxAliveAtMs = DateTime.now().millisecondsSinceEpoch;
      final rtt = (DateTime.now().millisecondsSinceEpoch - (d['ts'] as num).toInt()).clamp(1, 9999);
      lastRttMs = rtt;
      telemetry = telemetry.copyWithRx(rttMs: rtt);
      notifyListeners();
    } else if (t == 'displays:list' && d['displays'] is List) {
      final prevDisplayId = activeDisplayId;
      displays = (d['displays'] as List<dynamic>)
          .whereType<Map<String, dynamic>>()
          .map(RemoteDisplayInfo.fromJson)
          .toList();
      activeDisplayId = (d['activeDisplayId'] ?? '').toString();
      final activeDisp = displays.where((item) => item.id == activeDisplayId).firstOrNull ??
          (displays.isNotEmpty ? displays.first : null);
      final nextHz = (activeDisp != null && activeDisp.refreshRateHz > 0)
          ? activeDisp.refreshRateHz
          : 60;
      final hzChanged = nextHz != hostDisplayRefreshHz;
      hostDisplayRefreshHz = nextHz;
      if (prevDisplayId.isNotEmpty && activeDisplayId != prevDisplayId) {
        _displayModesTimeoutTimer?.cancel();
        _displayModesTimeoutTimer = null;
        hostDisplayModes = null;
        hostDisplayModesLoading = false;
      }
      if (hzChanged && engineMode == EngineMode.mach && phase == SessionPhase.connected) {
        unawaited(sendActiveEnginePolicy());
      }
      notifyListeners();
    } else if (t == 'display:modes') {
      final snap = HostDisplayModesSnapshot.fromJson(d);
      if (snap.displayId.isNotEmpty &&
          activeDisplayId.isNotEmpty &&
          snap.displayId != activeDisplayId) {
        return;
      }
      _displayModesTimeoutTimer?.cancel();
      _displayModesTimeoutTimer = null;
      hostDisplayModesLoading = false;
      hostDisplayModes = snap;
      if (snap.state != null) {
        hostDisplayModeState = snap.state!;
      }
      notifyListeners();
    } else if (t == 'display:mode_state') {
      final nextState = HostDisplayModeState.fromJson(d);
      final sig =
          '${nextState.status}|${nextState.deviceName}|${nextState.confirmDeadlineMs}|${nextState.ok}|${nextState.error}';
      final isDuplicate = sig == _lastModeStateSig;
      _lastModeStateSig = sig;
      hostDisplayModeState = nextState;
      if (!isDuplicate) {
        if (!nextState.ok && nextState.error.isNotEmpty) {
          _emitToast(formatDisplayModeError(nextState.error));
        } else if (nextState.status == 'reverted_timeout') {
          _emitToast('15 秒未确认，已自动还原电脑原始分辨率');
        } else if (nextState.status == 'reverted_manual') {
          _emitToast('已还原电脑原始分辨率');
        } else if (nextState.status == 'confirmed') {
          _emitToast('已保留新分辨率（退出或断连将自动还原）');
        }
        if (_hasRequestedHostDisplayModes &&
            (nextState.status == 'pending_confirm' ||
                nextState.status == 'confirmed' ||
                nextState.status.startsWith('reverted_'))) {
          requestHostDisplayModes(
            viewerWidth: _lastDisplayModesViewerWidth,
            viewerHeight: _lastDisplayModesViewerHeight,
            silent: true,
          );
        }
      }
      notifyListeners();
    } else if (t == 'diag:tx') {
      _lastRxAliveAtMs = DateTime.now().millisecondsSinceEpoch;
      telemetry = telemetry.copyWithTx(d);
      if (engineMode == EngineMode.cruise &&
          (telemetry.codecFallbackReason == 'hevc_sw_or_overload' ||
              telemetry.codecFallbackReason == 'hevc_bitrate_runaway')) {
        unawaited(
          renegotiateCruiseCodecFallback(
            reason: telemetry.codecFallbackReason ?? 'hevc_sw_or_overload',
          ),
        );
      }
      notifyListeners();
    } else if (t == 'clip:data') {
      final clip = (d['text'] ?? '').toString();
      if (!_clipboardCtrl.isClosed) _clipboardCtrl.add(clip);
    } else if (t == 'cursor:pos' && d['x'] is num && d['y'] is num) {
      final x = (d['x'] as num).toDouble().clamp(0.0, 1.0);
      final y = (d['y'] as num).toDouble().clamp(0.0, 1.0);
      remoteCursorNorm.value = Offset(x, y);
    } else if (t == 'audio:error') {
      _emitToast((d['message'] ?? '电脑端开启声音失败').toString());
    } else if (t == 'host:secure_desktop') {
      final nextActive = d['active'] == true;
      final nextElevated = d['elevatedConnected'] == true;
      if (nextActive != hostInSecureDesktop || nextElevated != hostElevatedConnected) {
        hostInSecureDesktop = nextActive;
        hostElevatedConnected = nextElevated;
        notifyListeners();
      }
    } else if (t == 'privacy:state') {
      privacyCurtain = PrivacyCurtainState.fromJson(d);
      notifyListeners();
    } else if (t == 'mach:config') {
      final accepted = d['accepted'] == true && d['pipeline']?.toString() == 'mach_native';
      if (accepted) {
        unawaited(_activateMachNativeFromConfig(d));
      } else {
        _deactivateMachNative(
          (d['fallbackReason'] ?? 'host_declined').toString(),
          notifyHost: false,
        );
      }
    } else if (t == 'mach:state') {
      if (d['pausedReason']?.toString() == 'secure_desktop') {
        _emitToast('远端进入安全桌面，等待恢复画面...');
      }
    } else if (t == 'mach:fallback') {
      _deactivateMachNative(
        (d['reason'] ?? 'host_fallback').toString(),
        notifyHost: false,
      );
    }
  }

  Future<void> _collectAndSendRxDiag() async {
    if (_pc == null) return;
    try {
      final stats = await _pc!.getStats();
      StatsReport? inStat;
      String? selectedPairId;
      StatsReport? activePair;
      final localCands = <String, Map<dynamic, dynamic>>{};
      final remoteCands = <String, Map<dynamic, dynamic>>{};
      final candidatePairs = <String, StatsReport>{};
      for (final s in stats) {
        if (s.type == 'inbound-rtp') {
          final kind = (s.values['kind'] ?? s.values['mediaType'] ?? '').toString();
          if (kind == 'video') {
            inStat = s;
          }
        } else if (s.type == 'transport') {
          final spid = (s.values['selectedCandidatePairId'] ?? '').toString();
          if (spid.isNotEmpty) selectedPairId = spid;
        } else if (s.type == 'local-candidate') {
          localCands[s.id] = s.values;
        } else if (s.type == 'remote-candidate') {
          remoteCands[s.id] = s.values;
        } else if (s.type == 'candidate-pair') {
          candidatePairs[s.id] = s;
          final state = (s.values['state'] ?? '').toString();
          final nominated = s.values['nominated'] == true || s.values['selected'] == true;
          if (state == 'succeeded' && (nominated || activePair == null)) {
            activePair = s;
          }
        }
      }

      final chosenPair =
          (selectedPairId != null ? candidatePairs[selectedPairId] : null) ?? activePair;

      final isRelayConn = _activeSignalingUrl != null && _activeSignalingUrl!.isNotEmpty;
      String routeTransport = telemetry.routeTransport;
      bool routeIsLocalFree = _currentTrafficLocalFree;
      if (chosenPair != null) {
        try {
          final lc = localCands[(chosenPair.values['localCandidateId'] ?? '').toString()];
          final rc = remoteCands[(chosenPair.values['remoteCandidateId'] ?? '').toString()];
          final lType = (lc?['candidateType'] ?? '').toString().toLowerCase();
          final rType = (rc?['candidateType'] ?? '').toString().toLowerCase();
          final lAddr = (lc?['address'] ?? lc?['ip'] ?? '').toString();
          final rAddr = (rc?['address'] ?? rc?['ip'] ?? '').toString();
          final classified = classifyTrafficRoute(
            isRelaySignaling: isRelayConn,
            forceTurnRelay: _forceTurnRelay,
            activeHostIp: _activeHostIp,
            localCandidateType: lType,
            remoteCandidateType: rType,
            localCandidateAddr: lAddr,
            remoteCandidateAddr: rAddr,
          );
          if (classified.routeLabel.isNotEmpty) {
            routeTransport = classified.routeLabel;
          }
          routeIsLocalFree = classified.isLocalFree;
          _currentTrafficLocalFree = routeIsLocalFree;
        } catch (_) {}

        final pairRx = (chosenPair.values['bytesReceived'] as num?)?.toInt() ?? 0;
        final pairTx = (chosenPair.values['bytesSent'] as num?)?.toInt() ?? 0;
        if (pairRx > 0 || pairTx > 0) {
          _trafficMeter.updateMeta(
            engineMode: engineMode == EngineMode.mach ? 'mach' : 'cruise',
            route: routeTransport,
          );
          _trafficMeter.updateCounters(
            pairRx,
            pairTx,
            pairId: chosenPair.id,
            isLocalFree: routeIsLocalFree,
          );
          if (inStat == null) {
            if (routeTransport == 'TURN 中继' && engineMode == EngineMode.mach) {
              unawaited(_evaluateMachTrafficGuard(routeIsRelay: true));
            }
            if (routeTransport != telemetry.routeTransport) {
              telemetry = telemetry.copyWithRx(routeTransport: routeTransport);
            }
            notifyListeners();
          }
        }
      }
      // B5-6: Report Mach Native 1Hz App-RTT & decoder/reassembler telemetry BEFORE the inStat == null guard,
      // because WebRTC still keeps a frozen inbound-rtp transceiver while Mach Native owns the video stream.
      if (machActivePipeline == 'mach_native') {
        final rttSec = (chosenPair?.values['currentRoundTripTime'] as num?)?.toDouble();
        final rttMs = rttSec != null && rttSec.isFinite && rttSec >= 0 ? (rttSec * 1000).round() : null;
        Map<String, dynamic> decStats = const {};
        try {
          decStats = await NativeBridge.machDecoderGetStats();
        } catch (_) {}
        final nowMs = DateTime.now().millisecondsSinceEpoch;
        final decTotal = (decStats['decodedFrames'] as num?)?.toInt() ?? 0;
        final pairRxBytes = (chosenPair?.values['bytesReceived'] as num?)?.toInt() ?? 0;
        double rxFps = 0;
        int rxKbps = 0;
        if (_machDiagPrevAtMs > 0 && nowMs > _machDiagPrevAtMs) {
          final dtSec = (nowMs - _machDiagPrevAtMs) / 1000.0;
          if (dtSec > 0) {
            rxFps = ((decTotal - _machDiagPrevDecodedFrames).clamp(0, 100000) / dtSec);
            rxKbps = (((pairRxBytes - _machDiagPrevBytesRx).clamp(0, 1 << 30) * 8) / dtSec / 1000.0).round();
          }
        }
        _machDiagPrevAtMs = nowMs;
        _machDiagPrevDecodedFrames = decTotal;
        _machDiagPrevBytesRx = pairRxBytes;
        final roundedRxFps = (rxFps * 10).round() / 10;
        final outW = (decStats['width'] as num?)?.toInt() ?? machNativeWidth;
        final outH = (decStats['height'] as num?)?.toInt() ?? machNativeHeight;
        final reasm = _machReassembler;
        telemetry = telemetry.copyWithRx(
          rxFps: roundedRxFps,
          rttMs: rttMs,
          rxW: outW,
          rxH: outH,
          routeTransport: routeTransport,
        );
        notifyListeners();
        sendReliable({
          't': 'diag:rx',
          'pipeline': 'mach_native',
          'rttMs': rttMs,
          'rxFps': roundedRxFps,
          'rxKbps': rxKbps,
          'decQueueDrops': (decStats['droppedFrames'] as num?)?.toInt() ?? 0,
          'reasmDrops': reasm?.droppedFrames ?? 0,
          'reasmPlis': reasm?.recentPliCount ?? 0,
          'reorderGraceTriggers': reasm?.reorderGraceTriggers ?? 0,
          'reorderGraceMaxWaitMs': reasm?.reorderGraceMaxWaitMs ?? 0,
          'w': outW,
          'h': outH,
        });
        return;
      }
      if (inStat == null) return;

      final v = inStat.values;
      double? rxFps = (v['framesPerSecond'] as num?)?.toDouble();
      double? decodeMs;
      int? jbMs;
      int? jbTargetStatMs;
      int? jbMinMs;

      final framesDec = (v['framesDecoded'] as num?)?.toInt() ?? 0;
      final totDec = (v['totalDecodeTime'] as num?)?.toDouble() ?? 0.0;
      final jbEmit = (v['jitterBufferEmittedCount'] as num?)?.toInt() ?? 0;
      final jbDel = (v['jitterBufferDelay'] as num?)?.toDouble() ?? 0.0;
      final jbTDel = (v['jitterBufferTargetDelay'] as num?)?.toDouble();
      final jbMDel = (v['jitterBufferMinimumDelay'] as num?)?.toDouble();

      if (_prevInSnap != null) {
        final dt = computeStatsDeltaSeconds(inStat.timestamp, _prevInSnap!.ts);
        final dF = framesDec - _prevInSnap!.framesDecoded;
        final dDecT = totDec - _prevInSnap!.totalDecodeTime;
        final dEmit = jbEmit - _prevInSnap!.jbEmit;

        if (dt > 0 && dF >= 0) {
          rxFps = dF / dt;
          if (dF > 0 && dDecT >= 0) {
            decodeMs = (dDecT / dF) * 1000.0;
          }
        }
        if (dEmit >= 5) {
          final dJb = jbDel - _prevInSnap!.jbDelay;
          if (dJb >= 0) jbMs = (dJb / dEmit * 1000.0).round();
          if (jbTDel != null && _prevInSnap!.jbTargetDelay != null) {
            final dT = jbTDel - _prevInSnap!.jbTargetDelay!;
            if (dT >= 0) jbTargetStatMs = (dT / dEmit * 1000.0).round();
          }
          if (jbMDel != null && _prevInSnap!.jbMinDelay != null) {
            final dM = jbMDel - _prevInSnap!.jbMinDelay!;
            if (dM >= 0) jbMinMs = (dM / dEmit * 1000.0).round();
          }
        }
      }

      _prevInSnap = _PrevInSnap(
        ts: inStat.timestamp,
        framesDecoded: framesDec,
        totalDecodeTime: totDec,
        jbEmit: jbEmit,
        jbDelay: jbDel,
        jbTargetDelay: jbTDel,
        jbMinDelay: jbMDel,
      );

      final decoderImpl = v['decoderImplementation']?.toString() ?? '';
      final rxHw = v['powerEfficientDecoder'] is bool ? v['powerEfficientDecoder'] as bool : null;
      final dropped = (v['framesDropped'] as num?)?.toInt() ?? 0;
      final freezes = (v['freezeCount'] as num?)?.toInt() ?? 0;
      final dropBurst = _prevRxDropped != null && (dropped - _prevRxDropped!) >= 3;
      final freezeBurst = _prevRxFreezes != null && freezes > _prevRxFreezes!;
      _prevRxDropped = dropped;
      _prevRxFreezes = freezes;
      if (dropBurst || freezeBurst) {
        final now = DateTime.now();
        if (now.difference(_lastPliSentAt).inMilliseconds >= 300) {
          _lastPliSentAt = now;
          sendReliable({'t': 'video:pli'});
        }
      }
      final rxW = (v['frameWidth'] as num?)?.toInt() ?? remoteRenderer.videoWidth;
      final rxH = (v['frameHeight'] as num?)?.toInt() ?? remoteRenderer.videoHeight;

      final roundedRxFps = rxFps != null ? double.parse(rxFps.toStringAsFixed(1)) : null;
      final roundedDecodeMs = decodeMs != null ? double.parse(decodeMs.toStringAsFixed(2)) : null;

      final isOverlayConn = !isRelayConn && _activeHostIp != null && isOverlayHost(_activeHostIp!);
      final isWanPath = isRelayConn || isOverlayConn;
      final jbDecision = _jbGuard.evaluate(
        isWan: isWanPath,
        rxFps: roundedRxFps,
        jbMs: jbMs,
        jbTargetMs: jbTargetStatMs,
        jbMinMs: jbMinMs,
        profileOverride: activeEngine.jitterProfile(isWan: isWanPath),
      );
      if (jbDecision != null) {
        if (jbDecision.sendPli) {
          final now = DateTime.now();
          if (now.difference(_lastPliSentAt).inMilliseconds >= 300) {
            _lastPliSentAt = now;
            sendReliable({'t': 'video:pli'});
          }
        }
        if (jbDecision.requestTrackRebind && _rendererInitialized) {
          final curObj = remoteRenderer.srcObject;
          if (curObj != null) {
            final capturedGen = _rtcGen;
            remoteRenderer.srcObject = null;
            Future<void>.delayed(const Duration(milliseconds: 30), () {
              if (!_manualDisconnect &&
                  _rtcGen == capturedGen &&
                  _rendererInitialized &&
                  _pc != null &&
                  remoteRenderer.srcObject == null) {
                remoteRenderer.srcObject = curObj;
              }
            });
          }
        }
      }

      if (routeTransport == 'TURN 中继' && engineMode == EngineMode.mach) {
        unawaited(_evaluateMachTrafficGuard(routeIsRelay: true));
      }
      telemetry = telemetry.copyWithRx(
        rxFps: roundedRxFps,
        decodeMs: roundedDecodeMs,
        decoder: decoderImpl,
        rxHw: rxHw,
        jbMs: jbMs,
        jbTargetMs: jbTargetStatMs,
        jbMinMs: jbMinMs,
        jbSettingMs: jbSettingMs,
        dropped: dropped,
        freezes: freezes,
        rxW: rxW,
        rxH: rxH,
        routeTransport: routeTransport,
        jbBloated: _jbGuard.jbBloated,
      );
      notifyListeners();

      sendReliable({
        't': 'diag:rx',
        'rxFps': roundedRxFps ?? 0,
        'decodeMs': roundedDecodeMs,
        'decoder': decoderImpl.isEmpty ? null : decoderImpl,
        'hw': rxHw,
        'jbMs': jbMs,
        'jbTargetMs': jbTargetStatMs,
        'jbMinMs': jbMinMs,
        'jbSettingMs': jbSettingMs,
        'jbBloated': _jbGuard.jbBloated,
        'jbHealCount': _jbGuard.healCount,
        'dropped': dropped,
        'freezes': freezes,
        'w': rxW,
        'h': rxH,
      });
    } catch (_) {}
  }

  static const Set<String> _orderedInputTypes = {
    'm:btn',
    'm:abs',
    'm:rel',
    'm:whl',
    'k:down',
    'k:up',
    'k:release_all',
    'text:unicode',
    'sys:sas',
  };

  void _clearPendingPointer() {
    _pointerFlushTimer?.cancel();
    _pointerFlushTimer = null;
    _pendingPointerType = null;
    _pendingRelDx = 0;
    _pendingRelDy = 0;
    _pendingAbsX = null;
    _pendingAbsY = null;
    _pendingWhlDx = 0;
    _pendingWhlDy = 0;
  }

  void _sendReliableRaw(Map<String, dynamic> payload) {
    final dc = _reliableDc;
    if (dc != null && dc.state == RTCDataChannelState.RTCDataChannelOpen) {
      dc.send(RTCDataChannelMessage(jsonEncode(payload)));
    }
  }

  void _sendFastImmediate(Map<String, dynamic> payload, {bool viaReliable = false}) {
    _lastPointerSentAtMs = DateTime.now().millisecondsSinceEpoch;
    if (viaReliable) {
      _sendReliableRaw(payload);
      return;
    }
    final dc = _unreliableDc;
    if (dc != null && dc.state == RTCDataChannelState.RTCDataChannelOpen) {
      dc.send(RTCDataChannelMessage(jsonEncode(payload)));
    } else {
      _sendReliableRaw(payload);
    }
  }

  void flushPendingPointer({bool viaReliable = false}) {
    _pointerFlushTimer?.cancel();
    _pointerFlushTimer = null;
    final pType = _pendingPointerType;
    if (pType == null) return;
    _pendingPointerType = null;

    if (pType == 'm:rel') {
      final dx = _pendingRelDx;
      final dy = _pendingRelDy;
      _pendingRelDx = 0;
      _pendingRelDy = 0;
      if (dx != 0 || dy != 0) {
        _sendFastImmediate({'t': 'm:rel', 'dx': dx, 'dy': dy}, viaReliable: viaReliable);
      }
    } else if (pType == 'm:abs') {
      final x = _pendingAbsX;
      final y = _pendingAbsY;
      _pendingAbsX = null;
      _pendingAbsY = null;
      if (x != null && y != null) {
        _sendFastImmediate({'t': 'm:abs', 'x': x, 'y': y}, viaReliable: viaReliable);
      }
    } else if (pType == 'm:whl') {
      final dx = _pendingWhlDx;
      final dy = _pendingWhlDy;
      _pendingWhlDx = 0;
      _pendingWhlDy = 0;
      if (dx != 0 || dy != 0) {
        _sendFastImmediate(
          {'t': 'm:whl', if (dx != 0) 'dx': dx, if (dy != 0) 'dy': dy},
          viaReliable: viaReliable,
        );
      }
    }
  }

  void sendReliable(Map<String, dynamic> payload) {
    final t = (payload['t'] ?? '').toString();
    if (_orderedInputTypes.contains(t)) {
      flushPendingPointer(viaReliable: true);
    }
    _sendReliableRaw(payload);
  }

  void sendPointerFast(Map<String, dynamic> payload) {
    final t = (payload['t'] ?? '').toString();
    if (t != 'm:rel' && t != 'm:abs' && t != 'm:whl') {
      flushPendingPointer();
      _sendFastImmediate(payload);
      return;
    }

    if (_pendingPointerType != null && _pendingPointerType != t) {
      flushPendingPointer();
    }

    final nowMs = DateTime.now().millisecondsSinceEpoch;
    final elapsed = nowMs - _lastPointerSentAtMs;
    if (_pendingPointerType == null &&
        _pointerFlushTimer == null &&
        elapsed >= _pointerCoalesceMs) {
      _sendFastImmediate(payload);
      return;
    }

    _pendingPointerType = t;
    if (t == 'm:rel') {
      _pendingRelDx += (payload['dx'] as num?)?.toDouble() ?? 0.0;
      _pendingRelDy += (payload['dy'] as num?)?.toDouble() ?? 0.0;
    } else if (t == 'm:abs') {
      final x = (payload['x'] as num?)?.toDouble();
      final y = (payload['y'] as num?)?.toDouble();
      if (x != null && y != null) {
        _pendingAbsX = x;
        _pendingAbsY = y;
      }
    } else if (t == 'm:whl') {
      _pendingWhlDx += (payload['dx'] as num?)?.toDouble() ?? 0.0;
      _pendingWhlDy += (payload['dy'] as num?)?.toDouble() ?? 0.0;
    }

    if (_pointerFlushTimer == null) {
      final waitMs = (_pointerCoalesceMs - elapsed).clamp(1, _pointerCoalesceMs);
      _pointerFlushTimer = Timer(Duration(milliseconds: waitMs), () {
        flushPendingPointer();
      });
    }
  }

  void sendPolicy({
    required String preset,
    required String resolution,
    required int fps,
    required int maxBitrateKbps,
    String? contentHint,
  }) {
    final safeHint = (contentHint == 'detail' || contentHint == 'text') ? contentHint : null;
    sendReliable({
      't': 'policy',
      'preset': preset,
      'resolution': resolution,
      'fps': fps,
      'maxBitrateKbps': maxBitrateKbps,
      'contentHint': ?safeHint,
    });
  }

  void setRemotePrivacyCurtain(bool enabled) {
    sendReliable({'t': 'privacy:set', 'enabled': enabled});
  }

  Future<bool> sendClipboardImagePng(Uint8List pngBytes) =>
      _fileTransfer.sendClipboardImagePng(pngBytes);

  void switchDisplay(String displayId) {
    final changed = activeDisplayId != displayId;
    activeDisplayId = displayId;
    if (changed) {
      _displayModesTimeoutTimer?.cancel();
      _displayModesTimeoutTimer = null;
      hostDisplayModes = null;
      hostDisplayModesLoading = false;
    }
    sendReliable({'t': 'display:switch', 'displayId': displayId});
    notifyListeners();
  }

  void requestHostDisplayModes({
    int viewerWidth = 0,
    int viewerHeight = 0,
    bool silent = false,
  }) {
    _hasRequestedHostDisplayModes = true;
    if (viewerWidth > 0 && viewerHeight > 0) {
      _lastDisplayModesViewerWidth = viewerWidth;
      _lastDisplayModesViewerHeight = viewerHeight;
    }
    final reqW = viewerWidth > 0 ? viewerWidth : _lastDisplayModesViewerWidth;
    final reqH = viewerHeight > 0 ? viewerHeight : _lastDisplayModesViewerHeight;
    if (!silent) {
      _displayModesTimeoutTimer?.cancel();
      hostDisplayModesLoading = true;
      _displayModesTimeoutTimer = Timer(const Duration(seconds: 6), () {
        _displayModesTimeoutTimer = null;
        if (!hostDisplayModesLoading) return;
        hostDisplayModesLoading = false;
        _emitToast('获取电脑分辨率列表超时，请确认电脑端版本并重试');
        notifyListeners();
      });
      notifyListeners();
    }
    sendReliable({
      't': 'display:modes_req',
      if (activeDisplayId.isNotEmpty) 'displayId': activeDisplayId,
      'viewerWidth': reqW,
      'viewerHeight': reqH,
    });
  }

  void setHostDisplayMode({
    required int width,
    required int height,
    int refreshRate = 0,
    String? deviceName,
  }) {
    if (!controlEnabled) {
      _emitToast(formatDisplayModeError('control_disabled'));
      return;
    }
    sendReliable({
      't': 'display:set_mode',
      if (activeDisplayId.isNotEmpty) 'displayId': activeDisplayId,
      if (deviceName != null && deviceName.isNotEmpty) 'deviceName': deviceName,
      'width': width,
      'height': height,
      'refreshRate': refreshRate,
    });
  }

  void confirmHostDisplayMode() {
    if (!controlEnabled) return;
    sendReliable({'t': 'display:confirm_mode'});
  }

  void revertHostDisplayMode({String deviceName = ''}) {
    if (!controlEnabled) return;
    sendReliable({
      't': 'display:revert_mode',
      if (deviceName.isNotEmpty) 'deviceName': deviceName,
    });
  }

  void requestHostAudio(bool enabled) {
    sendReliable({'t': 'audio:set', 'enabled': enabled});
    _emitToast(enabled ? '正在开启电脑声音同步...' : '正在关闭电脑声音，切回纯画面...');
  }

  void toggleAudioMute() {
    audioMuted = !audioMuted;
    final remoteTrack = _remoteAudioTrack;
    if (remoteTrack != null) {
      remoteTrack.enabled = !audioMuted;
    }
    final stream = remoteRenderer.srcObject;
    if (stream != null) {
      for (final t in stream.getAudioTracks()) {
        t.enabled = !audioMuted;
      }
    }
    notifyListeners();
  }

  Future<void> sendLocalFile(PickedLocalFile file) => _fileTransfer.sendLocalFile(file);

  Future<void> _cleanupRtc({bool preserveLogicalSession = false}) async {
    _deactivateMachNative('rtc_cleanup', notifyHost: false);
    _iceRestartTimer?.cancel();
    _iceRestartTimer = null;
    _iceRestartWatchdogTimer?.cancel();
    _iceRestartWatchdogTimer = null;
    _pendingIceRestartTimer?.cancel();
    _pendingIceRestartTimer = null;
    _pendingIceRestartAfterWs = false;
    _lastIceConnectionState = null;
    _iceRestartAttempts = 0;
    _iceRestartInFlight = false;
    _clearPendingPointer();
    _lastPointerSentAtMs = 0;
    _pingTimer?.cancel();
    _pingTimer = null;
    _diagTimer?.cancel();
    _diagTimer = null;
    _prevInSnap = null;
    _prevRxDropped = null;
    _prevRxFreezes = null;
    _lastPliSentAt = DateTime.fromMillisecondsSinceEpoch(0);
    _jbGuard.reset();
    remoteCursorNorm.value = null;
    _remoteAudioTrack = null;
    hostInSecureDesktop = false;
    hostElevatedConnected = false;
    _displayModesTimeoutTimer?.cancel();
    _displayModesTimeoutTimer = null;
    hostDisplayModes = null;
    hostDisplayModeState = const HostDisplayModeState();
    hostDisplayModesLoading = false;
    _hasRequestedHostDisplayModes = false;
    _lastDisplayModesViewerWidth = 0;
    _lastDisplayModesViewerHeight = 0;
    _lastModeStateSig = '';
    privacyCurtain = const PrivacyCurtainState();
    telemetry = const TelemetrySnapshot();
    _pendingRemoteIce.clear();
    await _fileTransfer.cleanup();
    _agentRpc.detachChannel('rtc_cleanup');
    if (!preserveLogicalSession) {
      mobileAgent.setSessionContext(connected: false, isEphemeral: false);
    }
    try {
      await _agentDc?.close();
    } catch (_) {}
    _agentDc = null;
    try {
      await _reliableDc?.close();
    } catch (_) {}
    _reliableDc = null;
    try {
      await _unreliableDc?.close();
    } catch (_) {}
    _unreliableDc = null;
    try {
      await _pc?.close();
    } catch (_) {}
    _pc = null;
    if (_rendererInitialized) {
      remoteRenderer.srcObject = null;
    }
    final oldFallback = _fallbackRemoteStream;
    _fallbackRemoteStream = null;
    if (oldFallback != null) {
      try {
        await oldFallback.dispose();
      } catch (_) {}
    }
  }

  Future<void> disconnect({bool silent = false, bool resetOfflineRetry = true}) async {
    _manualDisconnect = true;
    hostSupportsMobileAgentBridge = false;
    _engineSwitchTimer?.cancel();
    _engineSwitchTimer = null;
    engineSwitching = false;
    engineSwitchBusyMcp = false;
    pendingEngineSwitchTarget = null;
    machTrafficGuardPrompt = null;
    _machTrafficGuardDismissed = false;
    _pendingAuthPassword = null;
    _activeSessionToken = null;
    _wsSilentReconnecting = false;
    _wsSilentReconnectAttempt = 0;
    _wsSilentReconnectTimer?.cancel();
    _wsSilentReconnectTimer = null;
    if (resetOfflineRetry) {
      _hostOfflineRetryCount = 0;
    }
    _hostOfflineRetryTimer?.cancel();
    _hostOfflineRetryTimer = null;
    _wsGen++;
    _rtcGen++;
    _clearPendingPointer();
    _clearWsPongTimeout();
    _wsHeartbeatTimer?.cancel();
    _wsHeartbeatTimer = null;
    sendReliable({'t': 'k:release_all', 'reason': 'android_client_disconnect'});
    if (_ws != null) {
      _sendWs({'type': 'session:close', 'reason': '客户端主动断开'});
      try {
        await _ws!.close();
      } catch (_) {}
      _ws = null;
    }
    await _cleanupRtc();
    await _flushTrafficSession();
    _currentTrafficLocalFree = false;
    unawaited(NativeBridge.setNetworkFilterMode(dropTailscaleTunForTurn: false));
    unawaited(NativeBridge.clearClipboardImageCache());
    if (!silent) {
      _setPhase(SessionPhase.idle, '已断开');
    }
  }

  Future<void> verifyAliveOnResume() async {
    if (_manualDisconnect || phase != SessionPhase.connected) return;
    final dc = _reliableDc;
    final wsOpen = _ws != null;
    if (dc == null || dc.state != RTCDataChannelState.RTCDataChannelOpen || !wsOpen) {
      await reconnectSaved();
      return;
    }
    final probeStartedAt = DateTime.now().millisecondsSinceEpoch;
    sendReliable({'t': 'ping', 'ts': probeStartedAt});
    await Future<void>.delayed(const Duration(milliseconds: 2200));
    if (_manualDisconnect || phase != SessionPhase.connected) return;
    if (_lastRxAliveAtMs < probeStartedAt) {
      await reconnectSaved();
    }
  }

  Future<void> reconnectSaved() async {
    if (_activeSignalingUrl != null && _activeSignalingUrl!.isNotEmpty) {
      final baseKey = tokenKeyForEndpoint(signalingUrl: _activeSignalingUrl);
      final hostId = (_activeHostId != null && _activeHostId!.trim().isNotEmpty)
          ? _activeHostId!.trim()
          : await storage.getHostIdForKey(baseKey);
      final tok = await storage.getTokenForRelay(baseKey, hostId: hostId);
      if (tok != null && tok.isNotEmpty) {
        await connect(
          signalingUrl: _activeSignalingUrl,
          customIceRaw: _activeCustomIceRaw,
          sessionToken: tok,
          hostId: hostId,
        );
      }
      return;
    }
    if (_activeHostIp == null) return;
    final tok = await storage.getTokenForHost(
      _activeHostIp!,
      _activeHostPort,
      hostId: _activeHostId,
    );
    if (tok != null && tok.isNotEmpty) {
      await connect(
        hostIp: _activeHostIp!,
        port: _activeHostPort,
        sessionToken: tok,
        hostId: _activeHostId,
      );
    }
  }

  @override
  void dispose() {
    _engineSwitchTimer?.cancel();
    _engineSwitchTimer = null;
    _machNativeEventSub?.cancel();
    _machNativeEventSub = null;
    _mobileAgentNativeEventSub?.cancel();
    _mobileAgentNativeEventSub = null;
    mobileAgent.removeListener(notifyListeners);
    final wasInit = _rendererInitialized;
    _rendererInitialized = false;
    unawaited(disconnect(silent: true).whenComplete(() {
      mobileAgent.dispose();
    }));
    if (wasInit) {
      remoteRenderer.dispose();
    }
    remoteCursorNorm.dispose();
    _toastCtrl.close();
    _clipboardCtrl.close();
    super.dispose();
  }
}

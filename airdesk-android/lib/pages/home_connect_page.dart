// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'dart:async';
import 'dart:io';
import '../models/airdesk_models.dart';
import '../services/discovery_service.dart';
import '../services/lan_file_service.dart';
import '../services/native_bridge.dart';
import '../services/relay_share_token.dart';
import '../services/storage_service.dart';
import '../services/tablet_layout.dart';
import '../services/webrtc_session_service.dart';
import '../theme/airdesk_theme.dart';
import '../widgets/home/connect_new_host_sheet.dart';
import '../widgets/home/device_book_section.dart';
import '../widgets/home/engine_mode_slash_circle.dart';
import '../widgets/home/home_settings_sheet.dart';
import 'remote_stage_page.dart';

class HomeConnectPage extends StatefulWidget {
  final StorageService storage;
  final DiscoveryService discovery;
  final WebRtcSessionService session;
  final ValueNotifier<ThemeMode>? themeModeNotifier;
  final ValueNotifier<EngineMode>? engineModeNotifier;

  const HomeConnectPage({
    super.key,
    required this.storage,
    required this.discovery,
    required this.session,
    this.themeModeNotifier,
    this.engineModeNotifier,
  });

  @override
  State<HomeConnectPage> createState() => _HomeConnectPageState();
}

class _HomeConnectPageState extends State<HomeConnectPage> {
  final _ipCtrl = TextEditingController();
  final _pinCtrl = TextEditingController();
  final _relayUrlCtrl = TextEditingController();
  final _relayPinCtrl = TextEditingController();
  final _relayHostIdCtrl = TextEditingController();
  final _relayPasswordCtrl = TextEditingController();
  final _customIceCtrl = TextEditingController();
  final _manualRelayTokenCtrl = TextEditingController();
  bool _showManualRelayTokenInput = false;
  StreamSubscription<Map<String, dynamic>>? _appIntentSub;
  Timer? _wolProbeTimer;
  int _wolProbeTicks = 0;
  String? _wolTargetHostId;
  String? _wolTargetLabel;

  List<AirDeskHostInfo> _discovered = [];
  List<RecentHostEntry> _recent = [];
  List<SavedRemoteHost> _remoteHosts = [];
  List<SavedHostProfile> _hostProfiles = [];
  Map<String, RelayHostProbeStatus> _relayProbeStatus = {};
  Map<String, bool> _profileHasToken = {};
  Map<String, bool> _remoteHasToken = {};
  bool _scanning = false;
  bool _probingRelay = false;
  bool _batteryExempt = true;
  bool _navigatedToStage = false;
  bool _allowOverlayTun = false;
  bool _preferHevc = false;
  bool _relayHasToken = false;
  bool _relayUsePasswordAuth = false;
  bool _forceTurnRelay = false;
  String? _localTailscaleIp;
  List<String> _overlayIps = [];
  int _manualPort = DiscoveryService.defaultPort;
  ScenePreset _selectedPreset = ScenePreset.officeClear;
  EngineMode _engineMode = EngineMode.cruise;
  MachConfig _machConfig = const MachConfig();
  bool _machTrafficGuardEnabled = true;
  VideoDecoderCapabilities _decoderCaps = const VideoDecoderCapabilities();

  @override
  void initState() {
    super.initState();
    widget.session.addListener(_onSessionChange);
    _appIntentSub = NativeBridge.appIntents.listen(_handleAppIntent);
    _initData();
    NativeBridge.consumePendingAppIntent().then((pending) {
      if (pending != null && mounted) _handleAppIntent(pending);
    });
  }

  @override
  void dispose() {
    _appIntentSub?.cancel();
    _wolProbeTimer?.cancel();
    widget.session.removeListener(_onSessionChange);
    _ipCtrl.dispose();
    _pinCtrl.dispose();
    _relayUrlCtrl.dispose();
    _relayPinCtrl.dispose();
    _relayHostIdCtrl.dispose();
    _relayPasswordCtrl.dispose();
    _customIceCtrl.dispose();
    _manualRelayTokenCtrl.dispose();
    super.dispose();
  }

  Future<void> _initData() async {
    final recent = await widget.storage.getRecentHosts();
    final remotes = await widget.storage.getRemoteHosts();
    final hostProfiles = await widget.storage.getSavedHostProfiles();
    final allowOverlay = await widget.storage.getAllowOverlayTun();
    await NativeBridge.setAllowOverlayTun(allowOverlay);
    final overlayInfo = await NativeBridge.getOverlayNetworkInfo();
    final preset = await widget.storage.getScenePreset();
    final preferHevc = await widget.storage.getPreferHevc();
    final engineMode = await widget.storage.getEngineMode();
    final machConfig = await widget.storage.getMachConfig(
      isTablet: AirDeskLayoutMetrics.isCurrentDeviceTablet(),
    );
    final machGuard = await widget.storage.getMachTrafficGuardEnabled();
    final decoderCaps = await NativeBridge.getVideoDecoderCapabilities();
    final exempt = await NativeBridge.isIgnoringBatteryOptimizations();
    final savedRelay = await widget.storage.getRemoteRelayUrl();
    final savedCustomIce = await widget.storage.getCustomIceUrl();
    final forceTurnRelay = await widget.storage.getForceTurnRelay();
    final tokMap = <String, bool>{};
    for (final r in remotes) {
      final t = await widget.storage.getTokenForHost(r.ip, r.port);
      tokMap['${r.ip}:${r.port}'] = t != null && t.isNotEmpty;
    }
    final profileTokMap = <String, bool>{};
    for (final p in hostProfiles) {
      var hasTok = false;
      if (p.lastLanIp.isNotEmpty) {
        final lt = await widget.storage.getTokenForHost(
          p.lastLanIp,
          p.lastLanPort,
          hostId: p.hostId,
        );
        if (lt != null && lt.isNotEmpty) hasTok = true;
      }
      if (!hasTok && p.relayUrl.isNotEmpty) {
        final rk = WebRtcSessionService.tokenKeyForEndpoint(signalingUrl: p.relayUrl);
        final rt = await widget.storage.getTokenForRelay(rk, hostId: p.hostId);
        if (rt != null && rt.isNotEmpty) hasTok = true;
      }
      profileTokMap[p.hostId] = hasTok;
    }
    var relayTok = false;
    String? savedRelayHostId;
    if (savedRelay.isNotEmpty) {
      final rk = WebRtcSessionService.tokenKeyForEndpoint(signalingUrl: savedRelay);
      savedRelayHostId = await widget.storage.getHostIdForKey(rk);
      final rt = await widget.storage.getTokenForRelay(rk, hostId: savedRelayHostId);
      relayTok = rt != null && rt.isNotEmpty;
    }
    if (!mounted) return;
    setState(() {
      _recent = recent;
      _remoteHosts = remotes;
      _hostProfiles = hostProfiles;
      _profileHasToken = profileTokMap;
      _remoteHasToken = tokMap;
      _allowOverlayTun = allowOverlay;
      _localTailscaleIp = overlayInfo.tailscaleIp;
      _overlayIps = overlayInfo.overlayIps;
      _selectedPreset = preset;
      _preferHevc = preferHevc;
      _engineMode = engineMode;
      _machConfig = machConfig;
      _machTrafficGuardEnabled = machGuard;
      _decoderCaps = decoderCaps;
      _batteryExempt = exempt;
      _relayHasToken = relayTok;
      _forceTurnRelay = forceTurnRelay;
      if (savedRelay.isNotEmpty && _relayUrlCtrl.text.isEmpty) {
        _relayUrlCtrl.text = savedRelay;
      }
      if (savedRelayHostId != null && savedRelayHostId.isNotEmpty && _relayHostIdCtrl.text.isEmpty) {
        _relayHostIdCtrl.text = savedRelayHostId;
      }
      if (savedCustomIce.isNotEmpty && _customIceCtrl.text.isEmpty) {
        _customIceCtrl.text = savedCustomIce;
      }
      if (recent.isNotEmpty && _ipCtrl.text.isEmpty) {
        _ipCtrl.text = recent.first.ip;
      }
    });
    await _refreshAll();
  }

  Future<void> _refreshOverlayStatus() async {
    final overlayInfo = await NativeBridge.getOverlayNetworkInfo();
    if (!mounted) return;
    setState(() {
      _localTailscaleIp = overlayInfo.tailscaleIp;
      _overlayIps = overlayInfo.overlayIps;
    });
  }

  void _onSessionChange() {
    if (!mounted) return;
    final p = widget.session.phase;
    if (p != SessionPhase.idle &&
        p != SessionPhase.disconnected &&
        p != SessionPhase.error) {
      _wolProbeTimer?.cancel();
      _wolProbeTimer = null;
    }
    if ((p == SessionPhase.negotiatingRtc || p == SessionPhase.connected) &&
        !_navigatedToStage) {
      _navigatedToStage = true;
      Navigator.of(context)
          .push(
        MaterialPageRoute(
          builder: (_) => RemoteStagePage(
            storage: widget.storage,
            session: widget.session,
          ),
        ),
      )
          .then((_) {
        _navigatedToStage = false;
        _initData();
      });
      return;
    }
    if (_navigatedToStage) return;
    setState(() {});
  }

  Future<void> _scanLan() async {
    if (_scanning) return;
    setState(() => _scanning = true);
    final hosts = await widget.discovery.discoverHosts();
    if (!mounted) return;
    setState(() {
      _discovered = hosts;
      _scanning = false;
      if (hosts.isNotEmpty && _ipCtrl.text.trim().isEmpty) {
        _ipCtrl.text = hosts.first.ip;
      }
    });
  }

  Future<void> _probeSavedRelayHosts() async {
    if (_probingRelay || _hostProfiles.isEmpty) return;
    final byRelayUrl = <String, List<String>>{};
    final defaultRelayUrl = _relayUrlCtrl.text.trim();
    for (final profile in _hostProfiles) {
      final rUrl = profile.relayUrl.isNotEmpty ? profile.relayUrl : defaultRelayUrl;
      if (rUrl.isEmpty) continue;
      byRelayUrl.putIfAbsent(rUrl, () => []).add(profile.hostId);
    }
    if (byRelayUrl.isEmpty) return;
    if (mounted) setState(() => _probingRelay = true);
    final nextStatus = <String, RelayHostProbeStatus>{};
    await Future.wait(
      byRelayUrl.entries.map((entry) async {
        final res = await widget.discovery.probeRelayHosts(entry.key, entry.value);
        nextStatus.addAll(res);
      }),
    );
    if (!mounted) return;
    setState(() {
      _relayProbeStatus = nextStatus;
      _probingRelay = false;
    });
  }

  Future<void> _refreshAll() async {
    await Future.wait([
      _scanLan(),
      _probeSavedRelayHosts(),
    ]);
  }

  AirDeskHostInfo? _findDiscoveredByHostId(String hostId, {required bool isUsb}) {
    for (final h in _discovered) {
      if (h.isUsb == isUsb && h.hostId == hostId) return h;
    }
    return null;
  }

  Future<void> _smartConnectProfile(SavedHostProfile profile) async {
    if (profile.preferLanFirst) {
      final usbMatch = _findDiscoveredByHostId(profile.hostId, isUsb: true);
      if (usbMatch != null) {
        String? tok = await widget.storage.getTokenForHost(
          usbMatch.ip,
          usbMatch.port,
          hostId: profile.hostId,
        );
        if ((tok == null || tok.isEmpty) && profile.relayUrl.isNotEmpty) {
          final rk = WebRtcSessionService.tokenKeyForEndpoint(signalingUrl: profile.relayUrl);
          tok = await widget.storage.getTokenForRelay(rk, hostId: profile.hostId);
        }
        if (tok != null && tok.isNotEmpty) {
          _showSnack('已通过 USB 有线连接 (${usbMatch.ip})');
          await widget.session.connect(
            hostIp: usbMatch.ip,
            port: usbMatch.port,
            hostId: profile.hostId,
            sessionToken: tok,
          );
          return;
        }
      }

      final lanDiscovered = _findDiscoveredByHostId(profile.hostId, isUsb: false);
      final candidateIp = lanDiscovered?.ip ?? profile.lastLanIp;
      final candidatePort = lanDiscovered?.port ?? profile.lastLanPort;
      if (candidateIp.isNotEmpty) {
        final probed = await widget.discovery.probeSingleHttpHost(
          candidateIp,
          port: candidatePort,
          timeout: const Duration(milliseconds: 500),
        );
        if (!mounted) return;
        if (probed != null && probed.hostId.isNotEmpty && probed.hostId == profile.hostId) {
          String? tok = await widget.storage.getTokenForHost(
            probed.ip,
            probed.port,
            hostId: profile.hostId,
          );
          if ((tok == null || tok.isEmpty) && profile.relayUrl.isNotEmpty) {
            final rk = WebRtcSessionService.tokenKeyForEndpoint(signalingUrl: profile.relayUrl);
            tok = await widget.storage.getTokenForRelay(rk, hostId: profile.hostId);
          }
          if (tok != null && tok.isNotEmpty) {
            _showSnack('已通过局域网连接 (${probed.ip})');
            await widget.session.connect(
              hostIp: probed.ip,
              port: probed.port,
              hostId: profile.hostId,
              sessionToken: tok,
            );
            return;
          }
          _showPinDialog(probed.ip, probed.port);
          return;
        }
      }
    }

    if (profile.relayUrl.isNotEmpty) {
      final rk = WebRtcSessionService.tokenKeyForEndpoint(signalingUrl: profile.relayUrl);
      String? tok = await widget.storage.getTokenForRelay(rk, hostId: profile.hostId);
      if ((tok == null || tok.isEmpty) && profile.lastLanIp.isNotEmpty) {
        tok = await widget.storage.getTokenForHost(
          profile.lastLanIp,
          profile.lastLanPort,
          hostId: profile.hostId,
        );
      }
      final customIce = profile.customIceRaw.trim();
      if (tok != null && tok.isNotEmpty) {
        _showSnack('已切换公网连接');
        await widget.session.connect(
          signalingUrl: profile.relayUrl,
          customIceRaw: customIce.isEmpty ? null : customIce,
          sessionToken: tok,
          hostId: profile.hostId,
        );
        return;
      }
      setState(() {
        _relayUrlCtrl.text = profile.relayUrl;
        _relayHostIdCtrl.text = profile.hostId;
        if (customIce.isNotEmpty) _customIceCtrl.text = customIce;
      });
      _showRelayPinDialog();
      return;
    }

    if (profile.lastLanIp.isNotEmpty) {
      _showPinDialog(profile.lastLanIp, profile.lastLanPort);
      return;
    }
    _showSnack('未检测到该主机的局域网或公网可用路径');
  }

  void _showSnack(String text) {
    if (!mounted) return;
    final c = context.adColors;
    ScaffoldMessenger.of(context)
      ..clearSnackBars()
      ..showSnackBar(
        SnackBar(
          content: Text(text, style: TextStyle(color: c.textPrimary, fontSize: 13)),
          backgroundColor: c.surfaceSubtle,
          behavior: SnackBarBehavior.floating,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12),
            side: BorderSide(color: c.borderStrong),
          ),
        ),
      );
  }

  bool _parseUrlAndFill(String raw) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty) return false;
    try {
      final uri = Uri.parse(trimmed.contains('://') ? trimmed : 'http://$trimmed');
      if (uri.host.isEmpty) return false;
      _ipCtrl.text = uri.host;
      if (uri.hasPort && uri.port > 0 && uri.port <= 65535) {
        _manualPort = uri.port;
      }
      final join = uri.queryParameters['join'];
      if (join != null) {
        final cleanPin = join.replaceAll(RegExp(r'\D'), '');
        if (cleanPin.isNotEmpty) {
          _pinCtrl.text = cleanPin.substring(0, cleanPin.length.clamp(0, 6));
        }
      }
      setState(() {});
      return true;
    } catch (_) {
      return false;
    }
  }

  Future<bool> _pasteSmartFromClipboard() async {
    ClipboardData? data;
    try {
      data = await Clipboard.getData(Clipboard.kTextPlain);
    } catch (_) {
      data = null;
    }
    final txt = (data?.text ?? '').trim();
    if (txt.isEmpty) {
      setState(() => _showManualRelayTokenInput = true);
      _showSnack('剪贴板为空或读取受限，请手动粘贴连接口令');
      return false;
    }
    if (txt.startsWith(relaySharePrefix)) {
      return _applyRelayShareToken(txt);
    }
    final uri = Uri.tryParse(txt.contains('://') ? txt : 'http://$txt');
    final isPublicHttps = txt.startsWith('https://') ||
        (uri != null &&
            uri.host.isNotEmpty &&
            !_isLocalOrPrivateHost(uri.host) &&
            txt.startsWith('http'));
    if (isPublicHttps) {
      _relayUrlCtrl.text = txt;
      _parseRelayInput(txt);
      _showSnack('已识别公网中继地址');
      return true;
    }
    if (_parseUrlAndFill(txt)) {
      _showSnack('已识别连接地址：${_ipCtrl.text}:$_manualPort');
      return true;
    }
    _ipCtrl.text = txt;
    setState(() {});
    _showSnack('已填充到地址栏');
    return true;
  }

  bool _isLocalOrPrivateHost(String host) {
    final h = host.trim();
    return h == 'localhost' ||
        h.startsWith('127.') ||
        h.startsWith('192.168.') ||
        h.startsWith('10.') ||
        h.startsWith('100.') ||
        RegExp(r'^172\.(1[6-9]|2\d|3[0-1])\.').hasMatch(h);
  }

  Future<bool> _applyRelayShareToken(String rawToken) async {
    final decoded = decodeRelayShareToken(rawToken);
    if (!decoded.ok) {
      setState(() => _showManualRelayTokenInput = true);
      _showSnack(decoded.error);
      return false;
    }
    if (decoded.role == 'host') {
      _showSnack('这是被控端专用口令，请在控制端使用控制端口令');
      return false;
    }
    _relayUrlCtrl.text = decoded.url;
    _parseRelayInput(decoded.url);
    await widget.storage.setRemoteRelayUrl(decoded.url);
    if (decoded.hostId.isNotEmpty) {
      _relayHostIdCtrl.text = decoded.hostId;
      await widget.storage.upsertHostProfile(
        SavedHostProfile(
          hostId: decoded.hostId,
          hostLabel: decoded.label.isNotEmpty ? decoded.label : decoded.hostId,
          relayUrl: decoded.url,
          lastUsedMs: DateTime.now().millisecondsSinceEpoch,
        ),
      );
    }
    if (!mounted) return true;
    setState(() {
      _showManualRelayTokenInput = false;
      _manualRelayTokenCtrl.clear();
    });
    await _initData();
    final labelSuffix = decoded.label.isNotEmpty ? '（${decoded.label}）' : '';
    _showSnack('已导入公网中继分享口令$labelSuffix');
    return true;
  }

  void _handleAppIntent(Map<String, dynamic> payload) {
    if (!mounted) return;
    final kind = (payload['kind'] ?? '').toString();
    if (kind == 'relay_token') {
      final token = (payload['token'] ?? '').toString().trim();
      if (token.isEmpty) return;
      final decoded = decodeRelayShareToken(token);
      if (!decoded.ok) {
        _showSnack(decoded.error);
        return;
      }
      if (decoded.role == 'host') {
        _showSnack('这是被控端专用口令，请在控制端使用控制端口令');
        return;
      }
      final c = context.adColors;
      showDialog<void>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: const Text('导入公网中继口令', style: TextStyle(fontSize: 16)),
          content: Text(
            '中继地址：${decoded.url}'
            '${decoded.label.isNotEmpty ? "\n主机：${decoded.label}" : ""}'
            '${decoded.hostId.isNotEmpty ? "\nID：${decoded.hostId}" : ""}',
            style: TextStyle(fontSize: 13, color: c.textSecondary),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () {
                Navigator.of(ctx).pop();
                _applyRelayShareToken(token);
              },
              child: const Text('确认导入'),
            ),
          ],
        ),
      );
    } else if (kind == 'shared_image_png' && payload['bytes'] is Uint8List) {
      if (ModalRoute.of(context)?.isCurrent != true) return;
      if (widget.session.phase == SessionPhase.connected && widget.session.fileChannelReady) {
        widget.session.sendClipboardImagePng(payload['bytes'] as Uint8List);
      } else {
        _showSnack('请先连接目标电脑，再通过系统分享推送图片到电脑剪贴板');
      }
    }
  }

  Future<void> _triggerWakeOnLan(SavedHostProfile profile) async {
    final mac = sanitizeMacAddress(profile.macAddress);
    if (mac.isEmpty) {
      _showEditMacDialog(profile);
      return;
    }
    final res = await NativeBridge.sendWakeOnLan(mac);
    if (!mounted) return;
    if (!res.ok) {
      _showSnack(res.error.isNotEmpty ? res.error : '发送唤醒包失败');
      return;
    }
    _showSnack('已通过当前 Wi-Fi 发送唤醒魔术包（需与电脑同局域网且主板已开 WoL）');
    _wolProbeTimer?.cancel();
    _wolTargetHostId = profile.hostId;
    _wolTargetLabel = profile.hostLabel.isNotEmpty ? profile.hostLabel : profile.hostId;
    _wolProbeTicks = 0;
    _wolProbeTimer = Timer.periodic(const Duration(seconds: 3), (timer) async {
      _wolProbeTicks += 1;
      if (!mounted || _wolProbeTicks > 10) {
        timer.cancel();
        return;
      }
      await _refreshAll();
      if (!mounted) {
        timer.cancel();
        return;
      }
      final targetId = _wolTargetHostId;
      if (targetId == null) {
        timer.cancel();
        return;
      }
      final lanHit = _discovered.any((h) => h.hostId == targetId);
      final relayHit = _relayProbeStatus[targetId]?.online == true;
      if (lanHit || relayHit) {
        timer.cancel();
        _showSnack('${_wolTargetLabel ?? "电脑"} 已上线，点击设备簿即可直连');
      }
    });
  }

  Future<void> _showEditMacDialog(SavedHostProfile profile) async {
    final macCtrl = TextEditingController(text: profile.macAddress);
    try {
      await showDialog<void>(
        context: context,
        builder: (ctx) => AlertDialog(
          title: Text(
            '配置 MAC 地址 · ${profile.hostLabel.isNotEmpty ? profile.hostLabel : profile.hostId}',
            style: const TextStyle(fontSize: 15),
          ),
          content: TextField(
            controller: macCtrl,
            decoration: const InputDecoration(
              labelText: '物理网卡 MAC（如 AA:BB:CC:DD:EE:FF）',
              hintText: '留空可清除',
              border: OutlineInputBorder(),
              isDense: true,
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () async {
                final raw = macCtrl.text.trim();
                final clean = raw.isEmpty ? '' : sanitizeMacAddress(raw);
                if (raw.isNotEmpty && clean.isEmpty) {
                  _showSnack('MAC 格式无效，请输入 6 组十六进制（如 AA:BB:CC:DD:EE:FF）');
                  return;
                }
                await widget.storage.upsertHostProfile(
                  profile.copyWith(macAddress: clean),
                  allowClearMac: clean.isEmpty,
                );
                if (ctx.mounted) Navigator.of(ctx).pop();
                await _initData();
                _showSnack(clean.isEmpty ? '已清除 MAC 地址' : '已保存 MAC：$clean');
              },
              child: const Text('保存'),
            ),
          ],
        ),
      );
    } finally {
      macCtrl.dispose();
    }
  }

  ({String ip, int port}) _parseHostAndPort(String raw, int fallbackPort) {
    final s = raw.trim();
    if (s.isEmpty) return (ip: '', port: fallbackPort);
    try {
      final uri = Uri.parse(s.contains('://') ? s : 'http://$s');
      if (uri.host.isNotEmpty) {
        final p = (uri.hasPort && uri.port > 0 && uri.port <= 65535) ? uri.port : fallbackPort;
        return (ip: uri.host, port: p);
      }
    } catch (_) {}
    final colonIdx = s.lastIndexOf(':');
    if (colonIdx > 0 && !s.contains('[')) {
      final maybePort = int.tryParse(s.substring(colonIdx + 1));
      if (maybePort != null && maybePort > 0 && maybePort <= 65535) {
        return (ip: s.substring(0, colonIdx).trim(), port: maybePort);
      }
    }
    return (ip: s, port: fallbackPort);
  }

  void _showAddRemoteHostDialog() {
    final labelCtrl = TextEditingController();
    final ipCtrl = TextEditingController();
    final portCtrl = TextEditingController(text: '${DiscoveryService.defaultPort}');
    showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('添加异地电脑（Tailscale / ZeroTier）', style: TextStyle(fontSize: 16)),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            TextField(
              controller: labelCtrl,
              decoration: const InputDecoration(
                labelText: '备注名称（如 家里台式机）',
                border: OutlineInputBorder(),
                isDense: true,
              ),
            ),
            const SizedBox(height: 10),
            TextField(
              controller: ipCtrl,
              decoration: const InputDecoration(
                labelText: '异地 IP（如 100.64.0.1 或粘贴直连地址）',
                border: OutlineInputBorder(),
                isDense: true,
              ),
              onChanged: (v) {
                final t = v.trim();
                if (t.contains('://') || t.contains(':')) {
                  final parsed = _parseHostAndPort(t, DiscoveryService.defaultPort);
                  if (parsed.port != DiscoveryService.defaultPort) {
                    portCtrl.text = '${parsed.port}';
                  }
                }
              },
            ),
            const SizedBox(height: 10),
            TextField(
              controller: portCtrl,
              keyboardType: TextInputType.number,
              decoration: const InputDecoration(
                labelText: '信令端口（默认 47820）',
                border: OutlineInputBorder(),
                isDense: true,
              ),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () async {
              final parsed = _parseHostAndPort(
                ipCtrl.text,
                int.tryParse(portCtrl.text.trim()) ?? DiscoveryService.defaultPort,
              );
              if (parsed.ip.isEmpty) return;
              final port = int.tryParse(portCtrl.text.trim()) ?? parsed.port;
              final entry = SavedRemoteHost(
                label: labelCtrl.text.trim().isEmpty ? parsed.ip : labelCtrl.text.trim(),
                ip: parsed.ip,
                port: port.clamp(1, 65535),
                lastUsedMs: DateTime.now().millisecondsSinceEpoch,
              );
              await widget.storage.saveRemoteHost(entry);
              if (!ctx.mounted) return;
              Navigator.of(ctx).pop();
              await _initData();
            },
            child: const Text('保存主机'),
          ),
        ],
      ),
    );
  }

  Future<void> _tryUsbQuickConnect() async {
    _showSnack('正在探测 USB 有线 / ADB 通道...');
    final usbHost = await widget.discovery.probeUsbDirectHost();
    if (!mounted) return;
    if (usbHost != null) {
      _ipCtrl.text = usbHost.ip;
      _manualPort = usbHost.port;
      setState(() {});
      _showSnack('已命中 USB 直连：${usbHost.ip}:${usbHost.port}');
      await _connectHost(usbHost.ip, usbHost.port, tryToken: true);
      return;
    }
    _ipCtrl.text = '127.0.0.1';
    _manualPort = DiscoveryService.defaultPort;
    setState(() {});
    _showSnack('未检测到 ADB 转发或 USB RNDIS 网卡，请在电脑端点「USB 一键直连」或开启手机 USB 网络共享');
  }

  Future<void> _scanQrAndConnect() async {
    final raw = await NativeBridge.scanQrCode();
    if (!mounted || raw == null || raw.isEmpty) return;
    final trimmed = raw.trim();

    if (RegExp(r'^\d{6}$').hasMatch(trimmed)) {
      _pinCtrl.text = trimmed;
      _relayPinCtrl.text = trimmed;
      setState(() {});
      _showSnack('已识别 6 位配对码：$trimmed');
      return;
    }

    try {
      final uri = Uri.parse(trimmed.contains('://') ? trimmed : 'http://$trimmed');
      if (uri.host.isEmpty) {
        _showSnack('未识别到有效的 AirDesk 连接地址');
        return;
      }
      final rawPin = (uri.queryParameters['join'] ?? '').replaceAll(RegExp(r'\D'), '');
      final pin = rawPin.length >= 6 ? rawPin.substring(0, 6) : rawPin;
      final port = (uri.hasPort && uri.port > 0 && uri.port <= 65535)
          ? uri.port
          : DiscoveryService.defaultPort;
      final parsedIp = InternetAddress.tryParse(uri.host);
      var isPrivateIp = false;
      if (parsedIp != null && parsedIp.type == InternetAddressType.IPv4) {
        final b = parsedIp.rawAddress;
        isPrivateIp = b[0] == 10 ||
            b[0] == 127 ||
            (b[0] == 192 && b[1] == 168) ||
            (b[0] == 172 && b[1] >= 16 && b[1] <= 31);
      }

      if (WebRtcSessionService.isOverlayHost(uri.host)) {
        await widget.storage.saveRemoteHost(
          SavedRemoteHost(
            label: uri.host,
            ip: uri.host,
            port: port,
            lastUsedMs: DateTime.now().millisecondsSinceEpoch,
          ),
        );
        await _initData();
        if (!mounted) return;
        setState(() {
          if (pin.isNotEmpty) _pinCtrl.text = pin;
        });
        _showSnack('已识别 Tailscale 主机：${uri.host}:$port');
        await _connectHost(
          uri.host,
          port,
          tryToken: true,
          pinOverride: pin.length == 6 ? pin : null,
        );
      } else if (isPrivateIp || uri.scheme == 'http') {
        setState(() {
          _ipCtrl.text = uri.host;
          _manualPort = port;
          if (pin.isNotEmpty) _pinCtrl.text = pin;
        });
        _showSnack('已识别扫码直连：${uri.host}:$port');
        await _connectHost(
          uri.host,
          port,
          tryToken: true,
          pinOverride: pin.length == 6 ? pin : null,
        );
      } else {
        final portPart = uri.hasPort ? ':${uri.port}' : '';
        final relayBase = '${uri.scheme}://${uri.host}$portPart';
        setState(() {
          _relayUrlCtrl.text = relayBase;
          if (pin.isNotEmpty) _relayPinCtrl.text = pin;
        });
        _showSnack('已识别公网中继地址：$relayBase');
        await _connectRelay(
          tryToken: true,
          pinOverride: pin.length == 6 ? pin : null,
        );
      }
    } catch (_) {
      _showSnack('二维码格式无法识别：$trimmed');
    }
  }

  /// Resolve the stable hostId for an address we are about to connect to.
  ///
  /// Prefers an already-discovered host (no network cost), then falls back to a
  /// short probe of /api/discover. Returns '' when the host cannot be reached
  /// in time, in which case callers degrade to address-only behaviour.
  Future<String> _resolveHostIdFor(String ip, int port) async {
    final discovered = _findDiscoveredByAddress(ip, port);
    if (discovered != null && discovered.hostId.isNotEmpty) {
      return discovered.hostId;
    }
    try {
      final probed = await widget.discovery.probeSingleHttpHost(
        ip,
        port: port,
        timeout: const Duration(milliseconds: 1200),
      );
      if (probed != null && probed.hostId.isNotEmpty) return probed.hostId;
    } catch (_) {}
    return '';
  }

  AirDeskHostInfo? _findDiscoveredByAddress(String ip, int port) {
    for (final h in _discovered) {
      if (h.ip == ip && h.port == port) return h;
    }
    return null;
  }

  Future<void> _connectHost(
    String ip,
    int port, {
    bool tryToken = true,
    String? pinOverride,
    String? passwordOverride,
    String? hostId,
  }) async {
    final cleanIp = ip.trim();
    if (cleanIp.isEmpty) {
      _showSnack('请先选择在线电脑，或输入电脑局域网 IP');
      return;
    }

    // Resolve the host's stable identity so a token saved under a different
    // address for the same machine is still found.
    var resolvedHostId = (hostId ?? '').trim();
    if (tryToken && resolvedHostId.isEmpty) {
      resolvedHostId = await _resolveHostIdFor(cleanIp, port);
    }

    String? token;
    if (tryToken) {
      token = await widget.storage.getTokenForHost(
        cleanIp,
        port,
        hostId: resolvedHostId.isEmpty ? null : resolvedHostId,
      );
    }
    // 密码不做 trim：桌面端存的就是用户原样输入的内容（含首尾空格），
    // 这里 trim 会导致同一串密码在两端算出的 scrypt 结果不一致。
    final cleanPassword = passwordOverride ?? '';
    final pin = (pinOverride ?? _pinCtrl.text).replaceAll(RegExp(r'\D'), '');
    // Only prompt when there is no token, no unattended password, and no 6-digit PIN.
    if ((token == null || token.isEmpty) && cleanPassword.isEmpty && pin.length != 6) {
      if (!mounted) return;
      _showPinDialog(cleanIp, port, hostId: resolvedHostId.isEmpty ? null : resolvedHostId);
      return;
    }

    await widget.session.connect(
      hostIp: cleanIp,
      port: port,
      pinCode: cleanPassword.isEmpty && pin.length == 6 ? pin : null,
      sessionToken: cleanPassword.isEmpty ? token : null,
      password: cleanPassword.isNotEmpty ? cleanPassword : null,
      hostId: resolvedHostId.isEmpty ? null : resolvedHostId,
    );
  }

  void _showPinDialog(String ip, int port, {String? hostId}) {
    final pinCtrl = TextEditingController();
    final pwCtrl = TextEditingController();
    var usePassword = true;
    showDialog<void>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setDlgState) => AlertDialog(
          title: Text('连接到 $ip', style: const TextStyle(fontSize: 16)),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              SegmentedButton<bool>(
                segments: const [
                  ButtonSegment<bool>(value: true, label: Text('固定密码')),
                  ButtonSegment<bool>(value: false, label: Text('6 位配对码')),
                ],
                selected: {usePassword},
                onSelectionChanged: (s) => setDlgState(() => usePassword = s.first),
              ),
              const SizedBox(height: 14),
              if (usePassword)
                TextField(
                  controller: pwCtrl,
                  obscureText: true,
                  autofocus: true,
                  decoration: const InputDecoration(
                    labelText: '无人值守固定访问密码',
                    hintText: '验证成功后自动保存免密凭证',
                    border: OutlineInputBorder(),
                  ),
                )
              else
                TextField(
                  controller: pinCtrl,
                  keyboardType: TextInputType.number,
                  maxLength: 6,
                  autofocus: true,
                  style: const TextStyle(fontSize: 26, letterSpacing: 8, fontFamily: 'monospace'),
                  textAlign: TextAlign.center,
                  decoration: const InputDecoration(
                    labelText: '6 位配对码',
                    counterText: '',
                    border: OutlineInputBorder(),
                  ),
                ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: const Text('取消'),
            ),
            FilledButton(
              onPressed: () {
                if (usePassword) {
                  // 与桌面端保持一致：原样提交，不 trim（trim 会改变 scrypt 结果）
                  final pw = pwCtrl.text;
                  if (pw.length >= 6) {
                    Navigator.of(ctx).pop();
                    _connectHost(ip, port, tryToken: false, passwordOverride: pw, hostId: hostId);
                  }
                } else {
                  final p = pinCtrl.text.replaceAll(RegExp(r'\D'), '');
                  if (p.length == 6) {
                    _pinCtrl.text = p;
                    Navigator.of(ctx).pop();
                    _connectHost(ip, port, tryToken: false, pinOverride: p, hostId: hostId);
                  }
                }
              },
              child: const Text('发起连接'),
            ),
          ],
        ),
      ),
    );
  }

  Future<void> _refreshRelayTokenFlag(String rawUrl) async {
    final clean = rawUrl.trim();
    if (clean.isEmpty) {
      if (mounted && _relayHasToken) setState(() => _relayHasToken = false);
      return;
    }
    final rk = WebRtcSessionService.tokenKeyForEndpoint(signalingUrl: clean);
    final typedHostId = _relayHostIdCtrl.text.trim();
    final hid = typedHostId.isNotEmpty
        ? typedHostId
        : await widget.storage.getHostIdForKey(rk);
    final tok = await widget.storage.getTokenForRelay(rk, hostId: hid);
    if (mounted) {
      setState(() {
        _relayHasToken = tok != null && tok.isNotEmpty;
        if (hid != null && hid.isNotEmpty && _relayHostIdCtrl.text.isEmpty) {
          _relayHostIdCtrl.text = hid;
        }
      });
    }
  }

  void _parseRelayInput(String raw) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty) {
      _refreshRelayTokenFlag('');
      return;
    }
    try {
      final uri = Uri.parse(trimmed.contains('://') ? trimmed : 'https://$trimmed');
      final join = uri.queryParameters['join'];
      if (join != null) {
        final cleanPin = join.replaceAll(RegExp(r'\D'), '');
        if (cleanPin.isNotEmpty) {
          _relayPinCtrl.text = cleanPin.substring(0, cleanPin.length.clamp(0, 6));
        }
        final portPart = uri.hasPort ? ':${uri.port}' : '';
        _relayUrlCtrl.text = '${uri.scheme}://${uri.host}$portPart';
        _relayUrlCtrl.selection = TextSelection.fromPosition(
          TextPosition(offset: _relayUrlCtrl.text.length),
        );
      }
    } catch (_) {}
    _refreshRelayTokenFlag(_relayUrlCtrl.text);
  }

  Future<void> _connectRelay({bool tryToken = true, String? pinOverride}) async {
    final relayUrl = _relayUrlCtrl.text.trim();
    if (relayUrl.isEmpty) {
      _showSnack('请先填写公网信令服务器地址（如 https://relay.example.com）');
      return;
    }
    final customIce = _customIceCtrl.text.trim();
    await widget.storage.setRemoteRelayUrl(relayUrl);
    await widget.storage.setCustomIceUrl(customIce);

    if (!tryToken && _relayUsePasswordAuth) {
      final inputHostId = _relayHostIdCtrl.text.trim();
      final inputPassword = _relayPasswordCtrl.text;
      if (!RegExp(r'^[a-zA-Z0-9_-]{6,32}$').hasMatch(inputHostId)) {
        _showSnack('请输入有效的电脑端主机 ID（6~32 位字母或数字）');
        return;
      }
      if (inputPassword.length < 6) {
        _showSnack('请输入至少 6 位无人值守访问密码');
        return;
      }
      await widget.session.connect(
        signalingUrl: relayUrl,
        customIceRaw: customIce.isEmpty ? null : customIce,
        hostId: inputHostId,
        password: inputPassword,
      );
      return;
    }

    String? token;
    String? hostId;
    if (tryToken) {
      final rk = WebRtcSessionService.tokenKeyForEndpoint(signalingUrl: relayUrl);
      final typedHostId = _relayHostIdCtrl.text.trim();
      hostId = typedHostId.isNotEmpty
          ? typedHostId
          : await widget.storage.getHostIdForKey(rk);
      token = await widget.storage.getTokenForRelay(rk, hostId: hostId);
    }
    final pin = (pinOverride ?? _relayPinCtrl.text).replaceAll(RegExp(r'\D'), '');
    if ((token == null || token.isEmpty) && pin.length != 6) {
      if (!mounted) return;
      _showRelayPinDialog();
      return;
    }

    await widget.session.connect(
      signalingUrl: relayUrl,
      customIceRaw: customIce.isEmpty ? null : customIce,
      pinCode: pin.length == 6 ? pin : null,
      sessionToken: token,
      hostId: hostId,
    );
  }

  void _showRelayPinDialog() {
    final ctrl = TextEditingController();
    showDialog<void>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('输入远程电脑 6 位配对码', style: TextStyle(fontSize: 16)),
        content: TextField(
          controller: ctrl,
          keyboardType: TextInputType.number,
          maxLength: 6,
          autofocus: true,
          style: const TextStyle(fontSize: 26, letterSpacing: 8, fontFamily: 'monospace'),
          textAlign: TextAlign.center,
          decoration: const InputDecoration(
            labelText: '6 位配对码',
            counterText: '',
            border: OutlineInputBorder(),
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(ctx).pop(),
            child: const Text('取消'),
          ),
          FilledButton(
            onPressed: () {
              final p = ctrl.text.replaceAll(RegExp(r'\D'), '');
              if (p.length == 6) {
                _relayPinCtrl.text = p;
                Navigator.of(ctx).pop();
                _connectRelay(tryToken: false, pinOverride: p);
              }
            },
            child: const Text('连接公网中继'),
          ),
        ],
      ),
    );
  }

  String _formatFileBytes(int bytes) {
    if (bytes < 1024) return '$bytes B';
    if (bytes < 1024 * 1024) return '${(bytes / 1024).toStringAsFixed(1)} KB';
    return '${(bytes / (1024 * 1024)).toStringAsFixed(2)} MB';
  }

  Future<void> _showLanFileTransferSheet(String ip, int port, String title) async {
    final savedToken = await widget.storage.getTokenForHost(ip, port);
    if (!mounted) return;
    final pinCtrl = TextEditingController(text: _pinCtrl.text.trim());
    var files = <LanRemoteFile>[];
    var loading = true;
    var busy = false;
    var authRequired = false;
    double? progress;
    var statusText = '正在连接 $ip:$port 读取电脑共享目录...';
    var initialized = false;

    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setSheetState) {
          final c = ctx.adColors;
          Future<void> refreshList() async {
            if (!ctx.mounted) return;
            setSheetState(() {
              loading = true;
              statusText = '正在刷新电脑「下载/AirDesk」文件列表...';
            });
            final res = await LanFileService.listHostFiles(
              ip: ip,
              port: port,
              token: savedToken,
              pin: pinCtrl.text.trim(),
            );
            if (!ctx.mounted) return;
            setSheetState(() {
              loading = false;
              authRequired = res.authRequired;
              if (res.ok) {
                files = res.files;
                statusText = files.isEmpty
                    ? '电脑「下载/AirDesk」目录暂无文件，可直接发文件给电脑'
                    : '已就绪 · 电脑「下载/AirDesk」共 ${files.length} 个文件';
              } else {
                statusText = res.error ?? '读取失败';
              }
            });
          }

          Future<void> pickAndUpload() async {
            final picked = await NativeBridge.pickFileForTransfer();
            if (!ctx.mounted || picked == null) return;
            setSheetState(() {
              busy = true;
              progress = 0.0;
              statusText = '正在发送：${picked.name}...';
            });
            final res = await LanFileService.uploadFile(
              ip: ip,
              port: port,
              file: picked,
              token: savedToken,
              pin: pinCtrl.text.trim(),
              deleteSourceOnFinish: true,
              onProgress: (sent, total) {
                if (!ctx.mounted) return;
                setSheetState(() {
                  progress = total > 0 ? (sent / total).clamp(0.0, 1.0) : 1.0;
                  statusText =
                      '发送中 ${picked.name} (${_formatFileBytes(sent)} / ${_formatFileBytes(total)})';
                });
              },
            );
            if (!ctx.mounted) return;
            setSheetState(() {
              busy = false;
              progress = null;
              authRequired = res.authRequired;
              statusText = res.ok
                  ? '已发送至电脑：${res.savedName}'
                  : '发送失败：${res.error ?? "未知错误"}';
            });
            if (res.ok) {
              _showSnack('已发送到电脑「下载/AirDesk」：${res.savedName}');
              await refreshList();
            }
          }

          Future<void> downloadRemote(LanRemoteFile item) async {
            if (!ctx.mounted) return;
            setSheetState(() {
              busy = true;
              progress = 0.0;
              statusText = '正在下载：${item.name}...';
            });
            final res = await LanFileService.downloadFile(
              ip: ip,
              port: port,
              fileName: item.name,
              token: savedToken,
              pin: pinCtrl.text.trim(),
              onProgress: (rx, total) {
                if (!ctx.mounted) return;
                final effTotal = total > 0 ? total : item.size;
                setSheetState(() {
                  progress = effTotal > 0 ? (rx / effTotal).clamp(0.0, 1.0) : null;
                  statusText =
                      '下载中 ${item.name} (${_formatFileBytes(rx)} / ${_formatFileBytes(effTotal)})';
                });
              },
            );
            if (!ctx.mounted) return;
            setSheetState(() {
              busy = false;
              progress = null;
              authRequired = res.authRequired;
              statusText = res.ok
                  ? '已保存至手机：${res.displayPath}'
                  : '下载失败：${res.error ?? "未知错误"}';
            });
            if (res.ok) {
              _showSnack('已下载至手机 ${res.displayPath}');
            }
          }

          if (!initialized) {
            initialized = true;
            Future.microtask(refreshList);
          }

          return Padding(
            padding: EdgeInsets.fromLTRB(
              16,
              14,
              16,
              18 + MediaQuery.of(ctx).viewInsets.bottom,
            ),
            child: ConstrainedBox(
              constraints: BoxConstraints(
                maxHeight: MediaQuery.of(ctx).size.height * 0.78,
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Row(
                    children: [
                      Icon(Icons.swap_horiz_rounded, size: 19, color: c.accent),
                      const SizedBox(width: 7),
                      Expanded(
                        child: Text(
                          '局域网免控屏快传 · $title',
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.w700,
                            color: c.textPrimary,
                          ),
                        ),
                      ),
                      IconButton(
                        tooltip: '刷新文件列表',
                        onPressed: (loading || busy) ? null : refreshList,
                        icon: const Icon(Icons.refresh_rounded, size: 20),
                      ),
                      IconButton(
                        onPressed: () => Navigator.of(ctx).pop(),
                        icon: const Icon(Icons.close_rounded, size: 20),
                      ),
                    ],
                  ),
                  Text(
                    statusText,
                    style: TextStyle(
                      fontSize: 12,
                      color: authRequired ? c.warn : c.textSecondary,
                    ),
                  ),
                  if (progress != null) ...[
                    const SizedBox(height: 8),
                    LinearProgressIndicator(
                      value: progress,
                      minHeight: 5,
                      borderRadius: BorderRadius.circular(4),
                    ),
                  ],
                  if (authRequired) ...[
                    const SizedBox(height: 10),
                    Row(
                      children: [
                        Expanded(
                          child: TextField(
                            controller: pinCtrl,
                            keyboardType: TextInputType.number,
                            maxLength: 6,
                            decoration: const InputDecoration(
                              labelText: '输入电脑 6 位配对码解锁快传',
                              counterText: '',
                              isDense: true,
                              border: OutlineInputBorder(),
                            ),
                          ),
                        ),
                        const SizedBox(width: 8),
                        FilledButton(
                          onPressed: (loading || busy) ? null : refreshList,
                          child: const Text('验证'),
                        ),
                      ],
                    ),
                  ],
                  const SizedBox(height: 10),
                  SizedBox(
                    width: double.infinity,
                    height: 48,
                    child: FilledButton.icon(
                      onPressed: (busy || authRequired) ? null : pickAndUpload,
                      icon: const Icon(Icons.upload_file_rounded, size: 18),
                      label: const Text('选择手机文件发送到电脑'),
                    ),
                  ),
                  const SizedBox(height: 10),
                  Text(
                    '电脑「下载/AirDesk」文件列表（点右侧下载到手机）',
                    style: TextStyle(fontSize: 12, color: c.textSecondary),
                  ),
                  const SizedBox(height: 6),
                  if (loading)
                    const Padding(
                      padding: EdgeInsets.symmetric(vertical: 18),
                      child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
                    )
                  else if (files.isEmpty)
                    Padding(
                      padding: const EdgeInsets.symmetric(vertical: 14),
                      child: Text(
                        '暂无可下载文件（电脑端收到或放入「下载/AirDesk」的文件会出现在这里）',
                        style: TextStyle(fontSize: 12, color: c.textTertiary),
                      ),
                    )
                  else
                    Flexible(
                      child: Material(
                        color: c.surfaceSubtle,
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(12),
                          side: BorderSide(color: c.divider),
                        ),
                        clipBehavior: Clip.antiAlias,
                        child: ListView.separated(
                          shrinkWrap: true,
                          itemCount: files.length,
                          separatorBuilder: (_, _) => Divider(
                            height: 1,
                            thickness: 1,
                            color: c.divider,
                          ),
                          itemBuilder: (_, idx) {
                            final item = files[idx];
                            return Padding(
                              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                              child: Row(
                                children: [
                                  Icon(Icons.insert_drive_file_outlined, size: 18, color: c.accent),
                                  const SizedBox(width: 10),
                                  Expanded(
                                    child: Column(
                                      crossAxisAlignment: CrossAxisAlignment.start,
                                      children: [
                                        Text(
                                          item.name,
                                          maxLines: 1,
                                          overflow: TextOverflow.ellipsis,
                                          style: TextStyle(
                                            fontSize: 13.5,
                                            fontWeight: FontWeight.w500,
                                            color: c.textPrimary,
                                          ),
                                        ),
                                        Text(
                                          _formatFileBytes(item.size),
                                          style: TextStyle(fontSize: 11.5, color: c.textSecondary),
                                        ),
                                      ],
                                    ),
                                  ),
                                  IconButton(
                                    tooltip: '下载到手机',
                                    onPressed: busy ? null : () => downloadRemote(item),
                                    icon: Icon(Icons.download_rounded, size: 20, color: c.ok),
                                  ),
                                ],
                              ),
                            );
                          },
                        ),
                      ),
                    ),
                ],
              ),
            ),
          );
        },
      ),
    ).whenComplete(pinCtrl.dispose);
  }

  void _connectManual() {
    final parsed = _parseHostAndPort(_ipCtrl.text, _manualPort);
    if (parsed.ip.isEmpty) {
      _showSnack('请输入电脑 IP 地址');
      return;
    }
    _manualPort = parsed.port;
    _connectHost(parsed.ip, parsed.port, tryToken: true);
  }

  bool get _isSessionBusy {
    final p = widget.session.phase;
    return p == SessionPhase.connectingWs ||
        p == SessionPhase.waitingApproval ||
        p == SessionPhase.negotiatingRtc;
  }

  void _openConnectSheet({int initialMode = 0}) {
    final busy = _isSessionBusy;
    showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      builder: (ctx) => ConnectNewHostSheet(
        ipCtrl: _ipCtrl,
        pinCtrl: _pinCtrl,
        relayUrlCtrl: _relayUrlCtrl,
        relayPinCtrl: _relayPinCtrl,
        relayHostIdCtrl: _relayHostIdCtrl,
        relayPasswordCtrl: _relayPasswordCtrl,
        customIceCtrl: _customIceCtrl,
        manualRelayTokenCtrl: _manualRelayTokenCtrl,
        initialMode: initialMode,
        relayHasToken: _relayHasToken,
        relayUsePasswordAuth: _relayUsePasswordAuth,
        forceTurnRelay: _forceTurnRelay,
        showManualTokenInput: _showManualRelayTokenInput,
        busy: busy,
        onScanQr: _scanQrAndConnect,
        onPasteSmart: _pasteSmartFromClipboard,
        onApplyManualToken: _applyRelayShareToken,
        onIpChanged: (v) {
          final t = v.trim();
          if (t.contains('://') || t.contains('?join=')) {
            _parseUrlAndFill(t);
          }
        },
        onConnectManual: _connectManual,
        onUsbConnect: _tryUsbQuickConnect,
        onLanFileTransfer: () {
          final parsed = _parseHostAndPort(_ipCtrl.text, _manualPort);
          if (parsed.ip.isEmpty) {
            _showSnack('请先填写局域网电脑 IP');
            return;
          }
          _showLanFileTransferSheet(parsed.ip, parsed.port, parsed.ip);
        },
        onAddRemoteHost: _showAddRemoteHostDialog,
        onRelayUrlChanged: _parseRelayInput,
        onRelayAuthModeChanged: (usePassword) {
          setState(() => _relayUsePasswordAuth = usePassword);
        },
        onCustomIceChanged: (v) {
          widget.storage.setCustomIceUrl(v.trim());
        },
        onForceTurnChanged: (v) async {
          await widget.storage.setForceTurnRelay(v);
          if (mounted) setState(() => _forceTurnRelay = v);
        },
        onConnectRelayToken: () => _connectRelay(tryToken: true),
        onConnectRelayCredential: () => _connectRelay(tryToken: false),
      ),
    );
  }

  void _openSettingsPage() {
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => HomeSettingsPage(
          storage: widget.storage,
          mobileAgent: widget.session.mobileAgent,
          themeModeNotifier: widget.themeModeNotifier,
          engineModeNotifier: widget.engineModeNotifier,
          initialEngineMode: _engineMode,
          machConfig: _machConfig,
          machTrafficGuardEnabled: _machTrafficGuardEnabled,
          decoderCaps: _decoderCaps,
          selectedPreset: _selectedPreset,
          preferHevc: _preferHevc,
          allowOverlayTun: _allowOverlayTun,
          localTailscaleIp: _localTailscaleIp,
          overlayIps: _overlayIps,
          relayUrl: _relayUrlCtrl.text.trim(),
          customIceRaw: _customIceCtrl.text.trim(),
          forceTurnRelay: _forceTurnRelay,
          batteryExempt: _batteryExempt,
          onSelectEngineMode: (mode) async {
            await widget.session.setLocalEngineMode(mode);
            if (mounted) setState(() => _engineMode = mode);
          },
          onUpdateMachConfig: (cfg) async {
            await widget.session.updateMachConfig(cfg, rebuildIfCodecChanged: false);
            if (mounted) setState(() => _machConfig = cfg);
          },
          onToggleMachTrafficGuard: (enabled) {
            if (mounted) setState(() => _machTrafficGuardEnabled = enabled);
          },
          onSelectPreset: (preset) async {
            await widget.storage.setScenePreset(preset);
            if (mounted) setState(() => _selectedPreset = preset);
          },
          onToggleHevc: (v) async {
            await widget.storage.setPreferHevc(v);
            if (mounted) setState(() => _preferHevc = v);
          },
          onToggleAllowOverlayTun: (v) async {
            await widget.storage.setAllowOverlayTun(v);
            await NativeBridge.setAllowOverlayTun(v);
            if (mounted) setState(() => _allowOverlayTun = v);
            await _refreshOverlayStatus();
          },
          onRefreshOverlay: () async {
            await _refreshOverlayStatus();
            return (tailscaleIp: _localTailscaleIp, overlayIps: _overlayIps);
          },
          onAddRemoteHost: _showAddRemoteHostDialog,
          onSaveRelayDefaults: ({
            required String relayUrl,
            required String customIce,
            required bool forceTurn,
          }) async {
            _relayUrlCtrl.text = relayUrl;
            _customIceCtrl.text = customIce;
            await widget.storage.setRemoteRelayUrl(relayUrl);
            await widget.storage.setCustomIceUrl(customIce);
            await widget.storage.setForceTurnRelay(forceTurn);
            await _refreshRelayTokenFlag(relayUrl);
            if (mounted) setState(() => _forceTurnRelay = forceTurn);
          },
          onRequestBatteryExempt: () async {
            await NativeBridge.requestIgnoreBatteryOptimizations();
            await Future<void>.delayed(const Duration(milliseconds: 500));
            final exempt = await NativeBridge.isIgnoringBatteryOptimizations();
            if (mounted) setState(() => _batteryExempt = exempt);
            return exempt;
          },
        ),
      ),
    );
  }

  Widget _buildStatusBanner(AirDeskColors c) {
    final s = widget.session;
    if (s.phase == SessionPhase.idle) return const SizedBox.shrink();
    final isError = s.phase == SessionPhase.error;
    final isConnecting = _isSessionBusy;
    final accent = isError ? c.danger : c.accent;
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Material(
        color: c.surface,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(14),
          side: BorderSide(color: isError ? c.danger : c.borderStrong),
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          child: Row(
            children: [
              if (isConnecting)
                SizedBox(
                  width: 18,
                  height: 18,
                  child: CircularProgressIndicator(strokeWidth: 2, color: accent),
                )
              else
                Icon(
                  isError ? Icons.error_outline_rounded : Icons.info_outline_rounded,
                  size: 18,
                  color: accent,
                ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  s.statusMessage,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 13, color: c.textPrimary),
                ),
              ),
              if (isConnecting)
                TextButton(
                  onPressed: () => widget.session.disconnect(),
                  child: const Text('取消'),
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildBatteryBanner(AirDeskColors c) {
    if (_batteryExempt) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Material(
        color: c.surface,
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(14),
          side: BorderSide(color: c.divider),
        ),
        clipBehavior: Clip.antiAlias,
        child: InkWell(
          onTap: () async {
            await NativeBridge.requestIgnoreBatteryOptimizations();
            await Future<void>.delayed(const Duration(milliseconds: 500));
            final exempt = await NativeBridge.isIgnoringBatteryOptimizations();
            if (mounted) setState(() => _batteryExempt = exempt);
          },
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 11),
            child: Row(
              children: [
                Icon(Icons.battery_saver_rounded, size: 18, color: c.warn),
                const SizedBox(width: 10),
                Expanded(
                  child: Text(
                    '开启后台保活，切屏或锁屏时不断线',
                    style: TextStyle(fontSize: 13, color: c.textPrimary),
                  ),
                ),
                const SizedBox(width: 8),
                Text(
                  '去开启',
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: c.accent,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildEmptyState(AirDeskColors c) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 28, horizontal: 12),
      child: Column(
        children: [
          Container(
            width: 56,
            height: 56,
            decoration: BoxDecoration(
              color: c.surfaceSubtle,
              borderRadius: BorderRadius.circular(16),
              border: Border.all(color: c.divider),
            ),
            child: Icon(Icons.desktop_windows_rounded, size: 28, color: c.textSecondary),
          ),
          const SizedBox(height: 14),
          Text(
            '还没有保存的电脑',
            style: TextStyle(
              fontSize: 16,
              fontWeight: FontWeight.w600,
              color: c.textPrimary,
            ),
          ),
          const SizedBox(height: 6),
          Text(
            '在电脑端打开 AirDesk，扫一下二维码即可连接',
            textAlign: TextAlign.center,
            style: TextStyle(fontSize: 13, color: c.textSecondary),
          ),
          const SizedBox(height: 16),
          Wrap(
            spacing: 10,
            runSpacing: 8,
            alignment: WrapAlignment.center,
            children: [
              FilledButton.icon(
                onPressed: _scanQrAndConnect,
                icon: const Icon(Icons.qr_code_scanner_rounded, size: 18),
                label: const Text('扫码连接'),
              ),
              OutlinedButton.icon(
                onPressed: () => _openConnectSheet(),
                icon: const Icon(Icons.add_rounded, size: 18),
                label: const Text('手动连接'),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _buildNearbyLanSection(AirDeskColors c, bool busy) {
    final savedIds = _hostProfiles.map((p) => p.hostId).where((id) => id.isNotEmpty).toSet();
    final nearby = _discovered.where((h) {
      if (h.hostId.isNotEmpty && savedIds.contains(h.hostId)) return false;
      return true;
    }).toList();
    if (nearby.isEmpty) return const SizedBox.shrink();

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(left: 4, bottom: 8),
          child: Text(
            '附近局域网电脑',
            style: TextStyle(
              fontSize: 13,
              fontWeight: FontWeight.w600,
              color: c.textSecondary,
            ),
          ),
        ),
        Material(
          color: c.surface,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(14),
            side: BorderSide(color: c.divider),
          ),
          clipBehavior: Clip.antiAlias,
          child: Column(
            children: [
              for (int i = 0; i < nearby.length; i++) ...[
                if (i > 0)
                  Divider(
                    height: 1,
                    thickness: 1,
                    indent: 64,
                    color: c.divider,
                  ),
                _buildNearbyRow(c, nearby[i], busy),
              ],
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildNearbyRow(AirDeskColors c, AirDeskHostInfo host, bool busy) {
    final title = host.hostname.isNotEmpty ? host.hostname : host.ip;
    final subtitle = host.isUsb
        ? 'USB 有线直连 · ${host.ip}'
        : '局域网已发现 · ${host.ip}';
    return InkWell(
      onTap: busy
          ? null
          : () => _connectHost(
                host.ip,
                host.port,
                tryToken: true,
                hostId: host.hostId.isNotEmpty ? host.hostId : null,
              ),
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 68),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 10),
          child: Row(
            children: [
              Stack(
                clipBehavior: Clip.none,
                children: [
                  Container(
                    width: 40,
                    height: 40,
                    decoration: BoxDecoration(
                      color: c.surfaceSubtle,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: Icon(
                      host.isUsb ? Icons.usb_rounded : Icons.wifi_rounded,
                      size: 20,
                      color: c.textSecondary,
                    ),
                  ),
                  Positioned(
                    right: -2,
                    bottom: -2,
                    child: Container(
                      width: 11,
                      height: 11,
                      decoration: BoxDecoration(
                        color: c.ok,
                        shape: BoxShape.circle,
                        border: Border.all(color: c.surface, width: 2),
                      ),
                    ),
                  ),
                ],
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    Text(
                      title,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        fontSize: 15,
                        fontWeight: FontWeight.w600,
                        color: c.textPrimary,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      subtitle,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(fontSize: 12.5, color: c.textSecondary),
                    ),
                  ],
                ),
              ),
              IconButton(
                tooltip: '传文件',
                constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                onPressed: busy
                    ? null
                    : () => _showLanFileTransferSheet(host.ip, host.port, title),
                icon: Icon(Icons.folder_shared_outlined, size: 20, color: c.textSecondary),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildRecentSection(AirDeskColors c, bool busy) {
    if (_recent.isEmpty) return const SizedBox.shrink();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(left: 4, bottom: 8),
          child: Text(
            '最近连接',
            style: TextStyle(
              fontSize: 13,
              fontWeight: FontWeight.w600,
              color: c.textSecondary,
            ),
          ),
        ),
        Wrap(
          spacing: 8,
          runSpacing: 8,
          children: _recent.take(6).map((entry) {
            final label = entry.hostname.isNotEmpty ? entry.hostname : entry.ip;
            return ActionChip(
              avatar: Icon(Icons.history_rounded, size: 16, color: c.textSecondary),
              label: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              onPressed: busy ? null : () => _connectHost(entry.ip, entry.port, tryToken: true),
            );
          }).toList(),
        ),
      ],
    );
  }

  Future<void> _selectEngineModeFromHome(EngineMode mode) async {
    if (_engineMode == mode) return;
    setState(() => _engineMode = mode);
    widget.engineModeNotifier?.value = mode;
    await widget.storage.setEngineMode(mode);
  }

  Widget _buildTabletCommandDeck(
    AirDeskColors c,
    AirDeskLayoutMetrics layout,
    bool busy,
  ) {
    final isMach = _engineMode == EngineMode.mach;
    return SingleChildScrollView(
      padding: const EdgeInsets.fromLTRB(24, 24, 24, 32),
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 520),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.center,
            children: [
              EngineModeSlashCircle(
                mode: _engineMode,
                diameterOverride: layout.slashCircleDiameter,
                onSelectMode: _selectEngineModeFromHome,
              ),
              const SizedBox(height: 18),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(16),
                decoration: BoxDecoration(
                  color: c.surface,
                  borderRadius: BorderRadius.circular(16),
                  border: Border.all(
                    color: isMach ? c.accent.withValues(alpha: 0.4) : c.divider,
                  ),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Icon(
                          isMach ? Icons.bolt_rounded : Icons.near_me_rounded,
                          size: 18,
                          color: c.accent,
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            isMach ? '音爆发射台 · Mach 就绪' : '巡航模式 · Cruise 省流稳连',
                            style: TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w700,
                              color: c.textPrimary,
                            ),
                          ),
                        ),
                        TextButton(
                          onPressed: _openSettingsPage,
                          child: const Text('调参'),
                        ),
                      ],
                    ),
                    const SizedBox(height: 4),
                    Text(
                      isMach
                          ? '1:1 原生 · ${_machConfig.targetFps}fps · ${(_machConfig.maxBitrateKbps / 1000).round()}M · ${_decoderCaps.summaryLabel}'
                          : '画质预设：${_selectedPreset.label} · ${_preferHevc ? "智能 HEVC 优先" : "H.264 通用硬解"}',
                      style: TextStyle(
                        fontSize: 13,
                        color: c.textSecondary,
                        fontFeatures: const [FontFeature.tabularFigures()],
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 16),
              Wrap(
                spacing: 10,
                runSpacing: 10,
                alignment: WrapAlignment.center,
                children: [
                  FilledButton.icon(
                    onPressed: busy ? null : () => _openConnectSheet(),
                    icon: const Icon(Icons.add_rounded, size: 18),
                    label: const Text('连接电脑'),
                  ),
                  OutlinedButton.icon(
                    onPressed: busy ? null : _scanQrAndConnect,
                    icon: const Icon(Icons.qr_code_scanner_rounded, size: 18),
                    label: const Text('扫码连接'),
                  ),
                  OutlinedButton.icon(
                    onPressed: _openSettingsPage,
                    icon: const Icon(Icons.settings_outlined, size: 18),
                    label: const Text('全部设置'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = context.adColors;
    final busy = _isSessionBusy;
    final hasAnyDevice =
        _hostProfiles.isNotEmpty || _remoteHosts.isNotEmpty || _discovered.isNotEmpty;
    final layout = AirDeskLayoutMetrics.fromSize(MediaQuery.sizeOf(context));

    final deviceListView = RefreshIndicator(
      onRefresh: _refreshAll,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: EdgeInsets.fromLTRB(16, 12, 16, layout.useTwoPane ? 24 : 96),
        children: [
          _buildStatusBanner(c),
          _buildBatteryBanner(c),
          if (!layout.useTwoPane && _engineMode == EngineMode.mach) ...[
            Container(
              margin: const EdgeInsets.only(bottom: 12),
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
              decoration: BoxDecoration(
                color: c.surface,
                borderRadius: BorderRadius.circular(14),
                border: Border.all(color: c.accent.withValues(alpha: 0.4)),
              ),
              child: Row(
                children: [
                  Container(
                    width: 34,
                    height: 34,
                    decoration: BoxDecoration(
                      color: c.accentSoft,
                      borderRadius: BorderRadius.circular(10),
                    ),
                    child: Icon(Icons.bolt_rounded, size: 19, color: c.accent),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          '音爆发射台 · Mach 就绪',
                          style: TextStyle(
                            fontSize: 13.5,
                            fontWeight: FontWeight.w700,
                            color: c.textPrimary,
                          ),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          '1:1 原生 · ${_machConfig.targetFps}fps · ${(_machConfig.maxBitrateKbps / 1000).round()}M · ${_decoderCaps.summaryLabel}',
                          style: TextStyle(
                            fontSize: 12,
                            color: c.textSecondary,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ],
                    ),
                  ),
                  TextButton(
                    onPressed: _openSettingsPage,
                    child: const Text('调参'),
                  ),
                ],
              ),
            ),
          ],
          if (_hostProfiles.isNotEmpty || _remoteHosts.isNotEmpty) ...[
            DeviceBookSection(
              profiles: _hostProfiles,
              remoteHosts: _remoteHosts,
              discoveredHosts: _discovered,
              relayProbeStatus: _relayProbeStatus,
              profileHasToken: _profileHasToken,
              remoteHasToken: _remoteHasToken,
              busy: busy,
              scanning: _scanning || _probingRelay,
              onRefresh: _refreshAll,
              onConnect: _smartConnectProfile,
              onDelete: (p) async {
                await widget.storage.removeHostProfile(p.hostId);
                await _initData();
              },
              onQuickFile: (lanHost) => _showLanFileTransferSheet(
                lanHost.ip,
                lanHost.port,
                lanHost.hostname.isNotEmpty ? lanHost.hostname : lanHost.ip,
              ),
              onWakeOnLan: _triggerWakeOnLan,
              onEditMac: _showEditMacDialog,
              onConnectRemote: (r) => _connectHost(r.ip, r.port, tryToken: true),
              onQuickFileRemote: (r) => _showLanFileTransferSheet(r.ip, r.port, r.label),
              onDeleteRemote: (r) async {
                await widget.storage.removeRemoteHost(r.ip, r.port);
                await _initData();
              },
            ),
            const SizedBox(height: 16),
          ],
          if (!hasAnyDevice) _buildEmptyState(c),
          _buildNearbyLanSection(c, busy),
          if (_discovered.isNotEmpty && _recent.isNotEmpty) const SizedBox(height: 16),
          _buildRecentSection(c, busy),
        ],
      ),
    );

    return Scaffold(
      appBar: AppBar(
        titleSpacing: 16,
        title: Row(
          children: [
            Container(
              width: 30,
              height: 30,
              decoration: BoxDecoration(
                color: c.accentSoft,
                borderRadius: BorderRadius.circular(8),
                border: Border.all(color: c.divider),
              ),
              child: Icon(Icons.desktop_windows_rounded, size: 17, color: c.accent),
            ),
            const SizedBox(width: 10),
            Text(
              'AirDesk',
              style: TextStyle(
                fontSize: 19,
                fontWeight: FontWeight.w700,
                color: c.textPrimary,
                letterSpacing: 0.1,
              ),
            ),
            const SizedBox(width: 8),
            Flexible(
              child: InkWell(
                borderRadius: BorderRadius.circular(999),
                onTap: _openSettingsPage,
                child: Container(
                  padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2.5),
                  decoration: BoxDecoration(
                    color: c.accentSoft,
                    borderRadius: BorderRadius.circular(999),
                    border: Border.all(color: c.accent.withValues(alpha: 0.35)),
                  ),
                  child: Text(
                    _engineMode == EngineMode.mach ? '音爆' : '巡航',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 11,
                      fontWeight: FontWeight.w700,
                      color: c.accentText,
                    ),
                  ),
                ),
              ),
            ),
          ],
        ),
        actions: [
          IconButton(
            tooltip: '扫码连接',
            constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
            onPressed: busy ? null : _scanQrAndConnect,
            icon: const Icon(Icons.qr_code_scanner_rounded, size: 22),
          ),
          IconButton(
            tooltip: '设置',
            constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
            onPressed: _openSettingsPage,
            icon: const Icon(Icons.settings_outlined, size: 22),
          ),
          const SizedBox(width: 4),
        ],
      ),
      body: layout.useTwoPane
          ? Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                SizedBox(
                  width: layout.leftPaneWidth,
                  child: deviceListView,
                ),
                VerticalDivider(width: 1, thickness: 1, color: c.divider),
                Expanded(
                  child: _buildTabletCommandDeck(c, layout, busy),
                ),
              ],
            )
          : deviceListView,
      floatingActionButton: layout.useTwoPane
          ? null
          : FloatingActionButton.extended(
              onPressed: busy ? null : () => _openConnectSheet(),
              icon: const Icon(Icons.add_rounded),
              label: const Text('连接电脑'),
            ),
    );
  }
}

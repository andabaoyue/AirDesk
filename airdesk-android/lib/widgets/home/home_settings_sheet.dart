import 'dart:convert';
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../../models/airdesk_models.dart';
import '../../services/engines/cruise_cas_shader.dart';
import '../../services/keyboard_remap.dart';
import '../../services/mobile_agent_executor.dart';
import '../../services/native_bridge.dart';
import '../../services/storage_service.dart';
import '../../services/tablet_layout.dart';
import '../../services/traffic_meter.dart';
import '../../theme/airdesk_theme.dart';
import 'engine_mode_slash_circle.dart';

class HomeSettingsPage extends StatefulWidget {
  final StorageService storage;
  final ValueNotifier<ThemeMode>? themeModeNotifier;
  final ValueNotifier<EngineMode>? engineModeNotifier;
  final EngineMode initialEngineMode;
  final MachConfig machConfig;
  final bool machTrafficGuardEnabled;
  final VideoDecoderCapabilities decoderCaps;
  final ScenePreset selectedPreset;
  final bool preferHevc;
  final bool allowOverlayTun;
  final String? localTailscaleIp;
  final List<String> overlayIps;
  final String relayUrl;
  final String customIceRaw;
  final bool forceTurnRelay;
  final bool batteryExempt;
  final ValueChanged<EngineMode>? onSelectEngineMode;
  final ValueChanged<MachConfig>? onUpdateMachConfig;
  final ValueChanged<bool>? onToggleMachTrafficGuard;
  final ValueChanged<ScenePreset> onSelectPreset;
  final ValueChanged<bool> onToggleHevc;
  final ValueChanged<bool> onToggleAllowOverlayTun;
  final Future<({String? tailscaleIp, List<String> overlayIps})> Function() onRefreshOverlay;
  final VoidCallback onAddRemoteHost;
  final Future<void> Function({
    required String relayUrl,
    required String customIce,
    required bool forceTurn,
  }) onSaveRelayDefaults;
  final Future<bool> Function() onRequestBatteryExempt;
  final MobileAgentExecutor? mobileAgent;

  const HomeSettingsPage({
    super.key,
    required this.storage,
    this.themeModeNotifier,
    this.engineModeNotifier,
    this.initialEngineMode = EngineMode.cruise,
    this.machConfig = const MachConfig(),
    this.machTrafficGuardEnabled = true,
    this.decoderCaps = const VideoDecoderCapabilities(),
    required this.selectedPreset,
    required this.preferHevc,
    required this.allowOverlayTun,
    required this.localTailscaleIp,
    required this.overlayIps,
    required this.relayUrl,
    required this.customIceRaw,
    required this.forceTurnRelay,
    required this.batteryExempt,
    this.onSelectEngineMode,
    this.onUpdateMachConfig,
    this.onToggleMachTrafficGuard,
    required this.onSelectPreset,
    required this.onToggleHevc,
    required this.onToggleAllowOverlayTun,
    required this.onRefreshOverlay,
    required this.onAddRemoteHost,
    required this.onSaveRelayDefaults,
    required this.onRequestBatteryExempt,
    this.mobileAgent,
  });

  @override
  State<HomeSettingsPage> createState() => _HomeSettingsPageState();
}

class _HomeSettingsPageState extends State<HomeSettingsPage> {
  late ThemeMode _themeMode;
  late EngineMode _engineMode;
  late MachConfig _machConfig;
  late bool _machTrafficGuardEnabled;
  late ScenePreset _preset;
  CruiseCasLevel _cruiseCasLevel = CruiseCasLevel.off;
  bool _cruiseSmartHevc = false;
  late bool _allowOverlayTun;
  String? _tailscaleIp;
  late List<String> _overlayIps;
  late String _relayUrl;
  late String _customIceRaw;
  late bool _forceTurnRelay;
  late bool _batteryExempt;
  bool _refreshingOverlay = false;
  KeyRemapMode _keyRemapMode = KeyRemapMode.auto;
  int _tabletNavIndex = 0;
  TrafficStatsStoreData _trafficStats = const TrafficStatsStoreData();
  MobileAgentBridgeMode _mobileAgentMode = MobileAgentBridgeMode.off;
  bool _mobileAgentAutoDowngradeFull = true;
  MobileAgentTiers _mobileAgentTiers = const MobileAgentTiers();
  List<MobileAgentAuditEntry> _mobileAgentAudit = const [];

  @override
  void initState() {
    super.initState();
    _themeMode = widget.themeModeNotifier?.value ?? ThemeMode.system;
    _engineMode = widget.engineModeNotifier?.value ?? widget.initialEngineMode;
    _machConfig = widget.machConfig;
    _machTrafficGuardEnabled = widget.machTrafficGuardEnabled;
    _preset = widget.selectedPreset;
    _allowOverlayTun = widget.allowOverlayTun;
    _tailscaleIp = widget.localTailscaleIp;
    _overlayIps = List<String>.from(widget.overlayIps);
    _relayUrl = widget.relayUrl;
    _customIceRaw = widget.customIceRaw;
    _forceTurnRelay = widget.forceTurnRelay;
    _batteryExempt = widget.batteryExempt;
    _loadCruiseQualityPrefs();
  }

  Future<void> _loadCruiseQualityPrefs() async {
    final casWire = await widget.storage.getCruiseCasLevelWire();
    final smartHevc = await widget.storage.getCruiseSmartHevcEnabled();
    final keyRemapWire = await widget.storage.getKeyRemapMode();
    final traffic = await widget.storage.getTrafficStats();
    final mobileModeRaw = await widget.storage.getMobileAgentMode();
    final mobileAutoDown = await widget.storage.getMobileAgentAutoDowngradeFull();
    final mobileCapsRaw = await NativeBridge.mobileAgentGetCapabilities();
    final mobileAuditRaw = await widget.storage.getMobileAgentAuditJson();
    final parsedAudit = <MobileAgentAuditEntry>[];
    if (mobileAuditRaw != null && mobileAuditRaw.isNotEmpty) {
      try {
        final arr = jsonDecode(mobileAuditRaw);
        if (arr is List) {
          for (final item in arr.whereType<Map>()) {
            parsedAudit.add(
              MobileAgentAuditEntry.fromJson(Map<String, dynamic>.from(item)),
            );
          }
        }
      } catch (_) {}
    }
    if (!mounted) return;
    setState(() {
      _cruiseCasLevel = CruiseCasLevel.fromWire(casWire);
      _cruiseSmartHevc = smartHevc;
      _keyRemapMode = KeyRemapMode.fromWire(keyRemapWire);
      _trafficStats = traffic;
      _mobileAgentMode = MobileAgentBridgeMode.parse(mobileModeRaw);
      _mobileAgentAutoDowngradeFull = mobileAutoDown;
      _mobileAgentTiers = MobileAgentTiers.fromMap(mobileCapsRaw);
      _mobileAgentAudit = parsedAudit;
    });
  }

  Future<void> _refreshMobileAgentCaps() async {
    final caps = await NativeBridge.mobileAgentGetCapabilities();
    if (!mounted) return;
    setState(() => _mobileAgentTiers = MobileAgentTiers.fromMap(caps));
  }

  Future<void> _showMobileMcpSettingsSheet() async {
    await _refreshMobileAgentCaps();
    if (!mounted) return;
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: context.adColors.surface,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
      ),
      builder: (sheetCtx) {
        return StatefulBuilder(
          builder: (ctx, setSheetState) {
            final c = ctx.adColors;
            Future<void> refreshBoth() async {
              final caps = await NativeBridge.mobileAgentGetCapabilities();
              if (!mounted) return;
              setState(() => _mobileAgentTiers = MobileAgentTiers.fromMap(caps));
              if (ctx.mounted) setSheetState(() {});
            }

            return SafeArea(
              child: ConstrainedBox(
                constraints: BoxConstraints(
                  maxHeight: MediaQuery.of(ctx).size.height * 0.84,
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
                                Text(
                                  '反向 AI 通道 (Mobile MCP)',
                                  style: TextStyle(
                                    fontSize: 16,
                                    fontWeight: FontWeight.w700,
                                    color: c.textPrimary,
                                  ),
                                ),
                                const SizedBox(height: 2),
                                Text(
                                  '允许已连接电脑端的 Coding Agent 通过当前加密通道反向操控手机（默认关闭）',
                                  style: TextStyle(fontSize: 12, color: c.textSecondary),
                                ),
                              ],
                            ),
                          ),
                          IconButton(
                            onPressed: refreshBoth,
                            tooltip: '刷新权限状态',
                            icon: Icon(Icons.refresh_rounded, color: c.textSecondary),
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                      SegmentedButton<MobileAgentBridgeMode>(
                        segments: const [
                          ButtonSegment(value: MobileAgentBridgeMode.off, label: Text('关闭')),
                          ButtonSegment(value: MobileAgentBridgeMode.readonly, label: Text('只读')),
                          ButtonSegment(value: MobileAgentBridgeMode.confirm, label: Text('审批')),
                          ButtonSegment(value: MobileAgentBridgeMode.full, label: Text('全权')),
                        ],
                        selected: {_mobileAgentMode},
                        onSelectionChanged: (sel) async {
                          final next = sel.first;
                          if (widget.mobileAgent != null) {
                            await widget.mobileAgent!.setConfiguredMode(next);
                          } else {
                            await widget.storage.setMobileAgentMode(next.wire);
                          }
                          if (!mounted) return;
                          setState(() => _mobileAgentMode = next);
                          if (ctx.mounted) setSheetState(() {});
                        },
                      ),
                      const SizedBox(height: 8),
                      Text(
                        switch (_mobileAgentMode) {
                          MobileAgentBridgeMode.off => '默认关闭：拒绝电脑端任何反向手机 MCP 调用。',
                          MobileAgentBridgeMode.readonly =>
                            '只读模式：仅放行设备信息、沙盒列目录/读文件、控件树与单帧截屏，禁止点击与写入。',
                          MobileAgentBridgeMode.confirm =>
                            '交互审批（推荐）：只读自动放行；点击/滑动/输入/写文件逐条弹出 25 秒确认卡片或通知。',
                          MobileAgentBridgeMode.full =>
                            '全权模式：自动放行 Tier 1/2 操作（仍硬性拦截系统权限弹窗、密码框与支付敏感页）。',
                        },
                        style: TextStyle(fontSize: 12, color: c.textSecondary),
                      ),
                      SwitchListTile.adaptive(
                        contentPadding: EdgeInsets.zero,
                        title: Text(
                          '全权模式 30 分钟后自动回落为「审批」',
                          style: TextStyle(fontSize: 13.5, color: c.textPrimary),
                        ),
                        value: _mobileAgentAutoDowngradeFull,
                        onChanged: (v) async {
                          if (widget.mobileAgent != null) {
                            await widget.mobileAgent!.setAutoDowngradeFull(v);
                          } else {
                            await widget.storage.setMobileAgentAutoDowngradeFull(v);
                          }
                          if (!mounted) return;
                          setState(() => _mobileAgentAutoDowngradeFull = v);
                          if (ctx.mounted) setSheetState(() {});
                        },
                      ),
                      Divider(color: c.divider),
                      Text(
                        '能力档位与系统授权',
                        style: TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w700,
                          color: c.textPrimary,
                        ),
                      ),
                      const SizedBox(height: 6),
                      ListTile(
                        dense: true,
                        contentPadding: EdgeInsets.zero,
                        title: Text('Tier 1 · 应用沙盒与基础信息', style: TextStyle(color: c.textPrimary, fontSize: 13.5)),
                        subtitle: Text(
                          _mobileAgentTiers.sandboxRoot.isNotEmpty
                              ? '${_mobileAgentTiers.sandboxScope == 'public_downloads' ? '公开下载目录' : '应用私有目录（Android 11+ 分区存储）'}: ${_mobileAgentTiers.sandboxRoot}'
                              : 'Download/AirDesk 文件读写、剪贴板、打开链接',
                          style: TextStyle(color: c.textSecondary, fontSize: 11.5),
                        ),
                        trailing: Text('已就绪', style: TextStyle(color: c.ok, fontWeight: FontWeight.w600, fontSize: 12)),
                      ),
                      ListTile(
                        dense: true,
                        contentPadding: EdgeInsets.zero,
                        title: Text('Tier 2 · 无障碍服务（控件树 / 点击 / 零弹窗截屏）', style: TextStyle(color: c.textPrimary, fontSize: 13.5)),
                        subtitle: Text(
                          'Android 13/14+ 侧载 APK 请先在「应用信息 → 右上角」开启「允许受限制的设置」后再开启无障碍',
                          style: TextStyle(color: c.textSecondary, fontSize: 11.5),
                        ),
                        trailing: _mobileAgentTiers.accessibility
                            ? Text('已开启', style: TextStyle(color: c.ok, fontWeight: FontWeight.w600, fontSize: 12))
                            : TextButton(
                                onPressed: () async {
                                  await NativeBridge.mobileAgentOpenAccessibilitySettings();
                                },
                                child: const Text('去开启'),
                              ),
                      ),
                      ListTile(
                        dense: true,
                        contentPadding: EdgeInsets.zero,
                        title: Text('后台审批通知（Heads-up 允许/拒绝）', style: TextStyle(color: c.textPrimary, fontSize: 13.5)),
                        subtitle: Text(
                          '若未开启悬浮窗，请在系统「通知管理」开启 AirDesk「悬浮通知」，否则小米/OPPO 等系统会折叠进下拉栏',
                          style: TextStyle(color: c.textSecondary, fontSize: 11.5),
                        ),
                        trailing: _mobileAgentTiers.notificationsEnabled
                            ? TextButton(
                                onPressed: () async {
                                  await NativeBridge.mobileAgentOpenNotificationSettings();
                                },
                                child: const Text('悬浮设置'),
                              )
                            : TextButton(
                                onPressed: () async {
                                  await NativeBridge.mobileAgentRequestNotificationPermission();
                                  await refreshBoth();
                                },
                                child: const Text('去授权'),
                              ),
                      ),
                      ListTile(
                        dense: true,
                        contentPadding: EdgeInsets.zero,
                        title: Text('悬浮急停胶囊与全局审批浮卡（推荐开启）', style: TextStyle(color: c.textPrimary, fontSize: 13.5)),
                        subtitle: Text('跨 App 操控最佳体验：退后台自动显示可拖拽急停胶囊与倒计时审批浮卡', style: TextStyle(color: c.textSecondary, fontSize: 11.5)),
                        trailing: _mobileAgentTiers.overlayPermission
                            ? Text('已开启', style: TextStyle(color: c.ok, fontWeight: FontWeight.w600, fontSize: 12))
                            : TextButton(
                                onPressed: () async {
                                  await NativeBridge.mobileAgentOpenOverlaySettings();
                                },
                                child: const Text('去开启'),
                              ),
                      ),
                      ListTile(
                        dense: true,
                        contentPadding: EdgeInsets.zero,
                        title: Text('后台弹出界面权限（小米/HyperOS 跨 App 必开）', style: TextStyle(color: c.textPrimary, fontSize: 13.5)),
                        subtitle: Text('若需 AI 在后台自动打开其他应用或网页，请在「应用信息 → 其他权限」开启「后台弹出界面」', style: TextStyle(color: c.textSecondary, fontSize: 11.5)),
                        trailing: TextButton(
                          onPressed: () async {
                            await NativeBridge.mobileAgentOpenAppDetailsSettings();
                          },
                          child: const Text('应用信息'),
                        ),
                      ),
                      if (!_mobileAgentTiers.screenCapture)
                        ListTile(
                          dense: true,
                          contentPadding: EdgeInsets.zero,
                          title: Text('单帧截屏兜底授权 (MediaProjection)', style: TextStyle(color: c.textPrimary, fontSize: 13.5)),
                          subtitle: Text('Android 11+ 开启无障碍后无需此项；低版本或单独截屏可授权', style: TextStyle(color: c.textSecondary, fontSize: 11.5)),
                          trailing: TextButton(
                            onPressed: () async {
                              await NativeBridge.mobileAgentRequestMediaProjection();
                              await refreshBoth();
                            },
                            child: const Text('授权'),
                          ),
                        ),
                      if (_mobileAgentAudit.isNotEmpty) ...[
                        Divider(color: c.divider),
                        Text(
                          '最近脱敏调用记录 (${_mobileAgentAudit.length})',
                          style: TextStyle(
                            fontSize: 12.5,
                            fontWeight: FontWeight.w700,
                            color: c.textPrimary,
                          ),
                        ),
                        const SizedBox(height: 6),
                        for (final entry in _mobileAgentAudit.take(12))
                          Padding(
                            padding: const EdgeInsets.only(bottom: 4),
                            child: Text(
                              '[${entry.outcome}] ${entry.tool}: ${entry.summary} (${entry.durationMs}ms)',
                              style: TextStyle(fontSize: 11.5, color: c.textSecondary),
                              maxLines: 2,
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

  Future<void> _showTrafficDetailsSheet() async {
    final latest = await widget.storage.getTrafficStats();
    if (!mounted) return;
    setState(() => _trafficStats = latest);
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      backgroundColor: context.adColors.surface,
      shape: const RoundedRectangleBorder(
        borderRadius: BorderRadius.vertical(top: Radius.circular(18)),
      ),
      builder: (sheetCtx) {
        return StatefulBuilder(
          builder: (ctx, setSheetState) {
            final c = ctx.adColors;
            final st = _trafficStats;
            return SafeArea(
              child: ConstrainedBox(
                constraints: BoxConstraints(
                  maxHeight: MediaQuery.of(ctx).size.height * 0.72,
                ),
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(16, 14, 16, 16),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Row(
                        children: [
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: [
                                Text(
                                  '传输与流量统计',
                                  style: TextStyle(
                                    fontSize: 16,
                                    fontWeight: FontWeight.w600,
                                    color: c.textPrimary,
                                  ),
                                ),
                                const SizedBox(height: 2),
                                Text(
                                  '总传输 ${formatTrafficBytes(st.lifetimeTotalBytes)} · 最近 ${st.sessions.length} 次连接',
                                  style: TextStyle(fontSize: 12, color: c.textSecondary),
                                ),
                              ],
                            ),
                          ),
                          TextButton(
                            onPressed: st.lifetimeTotalBytes == 0 && st.sessions.isEmpty
                                ? null
                                : () async {
                                    final confirmed = await showDialog<bool>(
                                      context: ctx,
                                      builder: (dlgCtx) => AlertDialog(
                                        title: const Text('清空流量记录'),
                                        content: const Text('确定清空全部累计流量和历史连接记录吗？此操作不可撤销。'),
                                        actions: [
                                          TextButton(
                                            onPressed: () => Navigator.of(dlgCtx).pop(false),
                                            child: const Text('取消'),
                                          ),
                                          TextButton(
                                            onPressed: () => Navigator.of(dlgCtx).pop(true),
                                            child: const Text('清空'),
                                          ),
                                        ],
                                      ),
                                    );
                                    if (confirmed != true) return;
                                    final cleared = await widget.storage.clearTrafficStats();
                                    if (!mounted) return;
                                    setState(() => _trafficStats = cleared);
                                    if (ctx.mounted) setSheetState(() {});
                                  },
                            child: const Text('清空'),
                          ),
                        ],
                      ),
                      const SizedBox(height: 10),
                      Row(
                        children: [
                          Expanded(
                            child: Container(
                              padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
                              decoration: BoxDecoration(
                                color: c.surfaceSubtle,
                                borderRadius: BorderRadius.circular(10),
                                border: Border.all(color: c.divider),
                              ),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    '外网 / 异地流量',
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      color: c.textSecondary,
                                      fontWeight: FontWeight.w500,
                                    ),
                                  ),
                                  const SizedBox(height: 3),
                                  Text(
                                    formatTrafficBytes(st.lifetimeWanTotalBytes),
                                    style: TextStyle(
                                      fontSize: 15,
                                      fontWeight: FontWeight.w700,
                                      color: c.textPrimary,
                                    ),
                                  ),
                                  const SizedBox(height: 2),
                                  Text(
                                    '↓${formatTrafficBytes(st.lifetimeWanRxBytes)} · ↑${formatTrafficBytes(st.lifetimeWanTxBytes)}',
                                    style: TextStyle(fontSize: 10.5, color: c.textSecondary),
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                ],
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: Container(
                              padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 9),
                              decoration: BoxDecoration(
                                color: c.okSoft,
                                borderRadius: BorderRadius.circular(10),
                                border: Border.all(color: c.ok.withValues(alpha: 0.35)),
                              ),
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                children: [
                                  Text(
                                    '本地免流传输',
                                    style: TextStyle(
                                      fontSize: 11.5,
                                      color: c.ok,
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                  const SizedBox(height: 3),
                                  Text(
                                    formatTrafficBytes(st.lifetimeLocalTotalBytes),
                                    style: TextStyle(
                                      fontSize: 15,
                                      fontWeight: FontWeight.w700,
                                      color: c.textPrimary,
                                    ),
                                  ),
                                  const SizedBox(height: 2),
                                  Text(
                                    '↓${formatTrafficBytes(st.lifetimeLocalRxBytes)} · ↑${formatTrafficBytes(st.lifetimeLocalTxBytes)}',
                                    style: TextStyle(fontSize: 10.5, color: c.textSecondary),
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 8),
                      Text(
                        '局域网、USB 及电脑连手机热点直连仅在本地传输，不消耗运营商手机流量。',
                        style: TextStyle(fontSize: 11.5, color: c.textSecondary),
                      ),
                      const SizedBox(height: 10),
                      if (st.sessions.isEmpty)
                        Padding(
                          padding: const EdgeInsets.symmetric(vertical: 28),
                          child: Center(
                            child: Text(
                              '暂无连接流量记录',
                              style: TextStyle(fontSize: 13, color: c.textSecondary),
                            ),
                          ),
                        )
                      else
                        Flexible(
                          child: ListView.separated(
                            shrinkWrap: true,
                            itemCount: st.sessions.length,
                            separatorBuilder: (_, _) => const SizedBox(height: 8),
                            itemBuilder: (_, idx) {
                              final s = st.sessions[idx];
                              String dateStr = '未知时间';
                              if (s.startedAtMs > 0) {
                                final dt = DateTime.fromMillisecondsSinceEpoch(s.startedAtMs);
                                dateStr =
                                    '${dt.year}-${dt.month.toString().padLeft(2, '0')}-${dt.day.toString().padLeft(2, '0')} ${dt.hour.toString().padLeft(2, '0')}:${dt.minute.toString().padLeft(2, '0')}';
                              }
                              final dur = formatTrafficDuration(s.endedAtMs - s.startedAtMs);
                              final mode = s.engineMode == 'mach' ? '音爆' : '巡航';
                              final route = s.route.isNotEmpty ? ' · ${s.route}' : '';
                              return Container(
                                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                                decoration: BoxDecoration(
                                  color: c.surfaceSubtle,
                                  borderRadius: BorderRadius.circular(10),
                                  border: Border.all(color: c.divider),
                                ),
                                child: Row(
                                  children: [
                                    Expanded(
                                      child: Column(
                                        crossAxisAlignment: CrossAxisAlignment.start,
                                        children: [
                                          Text(
                                            s.hostLabel,
                                            style: TextStyle(
                                              fontSize: 13.5,
                                              fontWeight: FontWeight.w600,
                                              color: c.textPrimary,
                                            ),
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                          ),
                                          const SizedBox(height: 2),
                                          Text(
                                            '$dateStr · $dur · $mode$route',
                                            style: TextStyle(fontSize: 11.5, color: c.textSecondary),
                                          ),
                                        ],
                                      ),
                                    ),
                                    const SizedBox(width: 10),
                                    Column(
                                      crossAxisAlignment: CrossAxisAlignment.end,
                                      children: [
                                        Row(
                                          mainAxisSize: MainAxisSize.min,
                                          children: [
                                            Container(
                                              padding: const EdgeInsets.symmetric(
                                                horizontal: 5,
                                                vertical: 1.5,
                                              ),
                                              decoration: BoxDecoration(
                                                color: s.isPureLocalFree
                                                    ? c.okSoft
                                                    : (s.isMixedTraffic || s.route == 'TURN 中继'
                                                        ? c.warnSoft
                                                        : c.surfaceHover),
                                                borderRadius: BorderRadius.circular(5),
                                              ),
                                              child: Text(
                                                s.isPureLocalFree
                                                    ? '免流'
                                                    : (s.isMixedTraffic ? '混合' : '外网'),
                                                style: TextStyle(
                                                  fontSize: 10,
                                                  fontWeight: FontWeight.w600,
                                                  color: s.isPureLocalFree
                                                      ? c.ok
                                                      : (s.isMixedTraffic || s.route == 'TURN 中继'
                                                          ? c.warn
                                                          : c.textSecondary),
                                                ),
                                              ),
                                            ),
                                            const SizedBox(width: 6),
                                            Text(
                                              formatTrafficBytes(s.totalBytes),
                                              style: TextStyle(
                                                fontSize: 13.5,
                                                fontWeight: FontWeight.w600,
                                                color: c.textPrimary,
                                              ),
                                            ),
                                          ],
                                        ),
                                        const SizedBox(height: 2),
                                        Text(
                                          s.isMixedTraffic
                                              ? '外网 ${formatTrafficBytes(s.wanTotalBytes)} · 免流 ${formatTrafficBytes(s.localTotalBytes)}'
                                              : '↓${formatTrafficBytes(s.rxBytes)} · ↑${formatTrafficBytes(s.txBytes)}',
                                          style: TextStyle(fontSize: 11, color: c.textSecondary),
                                        ),
                                      ],
                                    ),
                                  ],
                                ),
                              );
                            },
                          ),
                        ),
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

  Future<void> _setKeyRemapMode(KeyRemapMode mode) async {
    setState(() => _keyRemapMode = mode);
    await widget.storage.setKeyRemapMode(mode.wireValue);
  }

  Future<void> _setEngineMode(EngineMode mode) async {
    setState(() => _engineMode = mode);
    widget.engineModeNotifier?.value = mode;
    await widget.storage.setEngineMode(mode);
    widget.onSelectEngineMode?.call(mode);
  }

  Future<void> _updateMachConfig(MachConfig next) async {
    setState(() => _machConfig = next);
    await widget.storage.setMachConfig(next);
    widget.onUpdateMachConfig?.call(next);
  }

  Future<void> _setThemeMode(ThemeMode mode) async {
    setState(() => _themeMode = mode);
    widget.themeModeNotifier?.value = mode;
    await widget.storage.setAppThemeMode(serializeAirDeskThemeMode(mode));
  }

  Widget _sectionLabel(String text) {
    final c = context.adColors;
    return Padding(
      padding: const EdgeInsets.fromLTRB(4, 18, 4, 8),
      child: Text(
        text,
        style: TextStyle(
          fontSize: 13,
          fontWeight: FontWeight.w600,
          color: c.textSecondary,
        ),
      ),
    );
  }

  Widget _groupBox(List<Widget> children) {
    final c = context.adColors;
    return Material(
      color: c.surface,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: BorderSide(color: c.divider, width: 1),
      ),
      clipBehavior: Clip.antiAlias,
      child: Column(
        children: [
          for (var i = 0; i < children.length; i++) ...[
            children[i],
            if (i < children.length - 1) Divider(height: 1, indent: 16, color: c.divider),
          ],
        ],
      ),
    );
  }

  Future<void> _openRelayDefaultsDialog() async {
    final urlCtrl = TextEditingController(text: _relayUrl);
    final iceCtrl = TextEditingController(text: _customIceRaw);
    var forceTurn = _forceTurnRelay;
    final saved = await showDialog<bool>(
      context: context,
      builder: (ctx) {
        return StatefulBuilder(
          builder: (ctx, setDlg) {
            return AlertDialog(
              title: const Text('默认公网中继与网络'),
              content: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    TextField(
                      controller: urlCtrl,
                      decoration: const InputDecoration(
                        labelText: '默认中继服务地址',
                        hintText: 'https://relay.example.com',
                      ),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: iceCtrl,
                      decoration: const InputDecoration(
                        labelText: '自定义 STUN/TURN（选填）',
                        hintText: '多个地址用逗号分隔',
                      ),
                    ),
                    const SizedBox(height: 8),
                    SwitchListTile(
                      contentPadding: EdgeInsets.zero,
                      title: const Text('强制走中继兜底'),
                      value: forceTurn,
                      onChanged: (v) => setDlg(() => forceTurn = v),
                    ),
                  ],
                ),
              ),
              actions: [
                TextButton(
                  onPressed: () => Navigator.of(ctx).pop(false),
                  child: const Text('取消'),
                ),
                FilledButton(
                  onPressed: () => Navigator.of(ctx).pop(true),
                  child: const Text('保存'),
                ),
              ],
            );
          },
        );
      },
    );
    if (saved == true) {
      final nextUrl = urlCtrl.text.trim();
      final nextIce = iceCtrl.text.trim();
      await widget.onSaveRelayDefaults(
        relayUrl: nextUrl,
        customIce: nextIce,
        forceTurn: forceTurn,
      );
      if (mounted) {
        setState(() {
          _relayUrl = nextUrl;
          _customIceRaw = nextIce;
          _forceTurnRelay = forceTurn;
        });
      }
    }
    urlCtrl.dispose();
    iceCtrl.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final c = context.adColors;
    final layout = AirDeskLayoutMetrics.fromSize(MediaQuery.sizeOf(context));
    final overlayDesc = _tailscaleIp != null && _tailscaleIp!.isNotEmpty
        ? '本机 Tailscale IP：$_tailscaleIp'
        : (_overlayIps.isNotEmpty
            ? '检测到异地组网 IP：${_overlayIps.join(", ")}'
            : '未检测到本机异地组网连接');

    final showModeSection = !layout.useTwoPane;
    final showEngineSection = !layout.useTwoPane || _tabletNavIndex == 0;
    final showAppearanceAndKeyboard = !layout.useTwoPane || _tabletNavIndex == 1;
    final showNetworkSection = !layout.useTwoPane || _tabletNavIndex == 2;
    final showRuntimeAboutSection = !layout.useTwoPane || _tabletNavIndex == 3;

    final singlePaneList = ListView(
        key: layout.useTwoPane ? ValueKey<int>(_tabletNavIndex) : null,
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 32),
        children: [
          if (showModeSection) ...[
            _sectionLabel('运行模式'),
            _groupBox([
              Padding(
                padding: const EdgeInsets.fromLTRB(14, 16, 14, 14),
                child: Column(
                  children: [
                    EngineModeSlashCircle(
                      mode: _engineMode,
                      onSelectMode: _setEngineMode,
                    ),
                    const SizedBox(height: 12),
                    Text(
                      _engineMode == EngineMode.mach
                          ? '音爆 · Mach：满码率、1:1 原生分辨率、无降帧，适合局域网 / 高速直连'
                          : '巡航 · Cruise：省流量、抗弱网自适应，适合公网中继与移动网络',
                      textAlign: TextAlign.center,
                      style: TextStyle(fontSize: 12.5, color: c.textSecondary, height: 1.4),
                    ),
                  ],
                ),
              ),
            ]),
          ],
          if (showAppearanceAndKeyboard) ...[
            _sectionLabel('外观'),
          _groupBox([
            Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '主题外观',
                    style: TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                      color: c.textPrimary,
                    ),
                  ),
                  const SizedBox(height: 10),
                  Container(
                    padding: const EdgeInsets.all(3),
                    decoration: BoxDecoration(
                      color: c.surfaceSubtle,
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Row(
                      children: [
                        for (final item in const [
                          (ThemeMode.system, '跟随系统'),
                          (ThemeMode.light, '浅色'),
                          (ThemeMode.dark, '深色'),
                        ])
                          Expanded(
                            child: InkWell(
                              borderRadius: BorderRadius.circular(9),
                              onTap: () => _setThemeMode(item.$1),
                              child: Container(
                                constraints: const BoxConstraints(minHeight: 40),
                                alignment: Alignment.center,
                                padding: const EdgeInsets.symmetric(vertical: 8),
                                decoration: BoxDecoration(
                                  color: _themeMode == item.$1 ? c.surface : Colors.transparent,
                                  borderRadius: BorderRadius.circular(9),
                                  border: _themeMode == item.$1
                                      ? Border.all(color: c.divider)
                                      : null,
                                ),
                                child: Text(
                                  item.$2,
                                  style: TextStyle(
                                    fontSize: 13.5,
                                    fontWeight: _themeMode == item.$1
                                        ? FontWeight.w600
                                        : FontWeight.w500,
                                    color: _themeMode == item.$1
                                        ? c.textPrimary
                                        : c.textSecondary,
                                  ),
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ],
              ),
            ),
          ]),
          ],
          if (showEngineSection && _engineMode == EngineMode.cruise) ...[
            _sectionLabel('巡航 · 默认画面'),
            _groupBox([
              for (final p in ScenePreset.values)
                ListTile(
                  minTileHeight: 56,
                  title: Text(
                    p.label,
                    style: TextStyle(
                      fontSize: 15,
                      fontWeight: _preset == p ? FontWeight.w600 : FontWeight.w500,
                      color: c.textPrimary,
                    ),
                  ),
                  subtitle: Text(
                    p.subtitle,
                    style: TextStyle(fontSize: 12.5, color: c.textSecondary),
                  ),
                  trailing: Icon(
                    _preset == p ? Icons.check_circle_rounded : Icons.circle_outlined,
                    color: _preset == p ? c.accent : c.textTertiary,
                  ),
                  onTap: () {
                    setState(() => _preset = p);
                    widget.onSelectPreset(p);
                  },
                ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 10, 16, 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '巡航 · 视频编码',
                      style: TextStyle(
                        fontSize: 14.5,
                        fontWeight: FontWeight.w600,
                        color: c.textPrimary,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      '默认 H.264 通用硬编，优先 HEVC 为实验性省流选项（本机：${widget.decoderCaps.summaryLabel}）',
                      style: TextStyle(fontSize: 12, color: c.textSecondary),
                    ),
                    const SizedBox(height: 10),
                    Container(
                      padding: const EdgeInsets.all(3),
                      decoration: BoxDecoration(
                        color: c.surfaceSubtle,
                        borderRadius: BorderRadius.circular(11),
                        border: Border.all(color: c.divider),
                      ),
                      child: Row(
                        children: [
                          for (final opt in const [
                            (false, 'H.264 通用'),
                            (true, '优先 HEVC'),
                          ])
                            Expanded(
                              child: GestureDetector(
                                behavior: HitTestBehavior.opaque,
                                onTap: () async {
                                  if (_cruiseSmartHevc == opt.$1) return;
                                  setState(() => _cruiseSmartHevc = opt.$1);
                                  await widget.storage.setCruiseSmartHevcEnabled(opt.$1);
                                  widget.onToggleHevc(opt.$1);
                                },
                                child: Container(
                                  constraints: const BoxConstraints(minHeight: 38),
                                  alignment: Alignment.center,
                                  padding: const EdgeInsets.symmetric(vertical: 7),
                                  decoration: BoxDecoration(
                                    color: _cruiseSmartHevc == opt.$1 ? c.surface : Colors.transparent,
                                    borderRadius: BorderRadius.circular(8),
                                    border: _cruiseSmartHevc == opt.$1
                                        ? Border.all(color: c.divider)
                                        : null,
                                  ),
                                  child: Text(
                                    opt.$2,
                                    style: TextStyle(
                                      fontSize: 13,
                                      fontWeight: _cruiseSmartHevc == opt.$1
                                          ? FontWeight.w600
                                          : FontWeight.w500,
                                      color: _cruiseSmartHevc == opt.$1
                                          ? c.textPrimary
                                          : c.textSecondary,
                                    ),
                                  ),
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 14),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '巡航 GPU 锐化（AMD CAS）',
                      style: TextStyle(
                        fontSize: 14.5,
                        fontWeight: FontWeight.w600,
                        color: c.textPrimary,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      CruiseCasShaderController.isShaderSupported
                          ? '零流量开销提升弱网小字清晰度（默认关闭，可按需开启）'
                          : '当前设备渲染器不支持 GPU 锐化（开启时自动启用高阶缩放滤波）',
                      style: TextStyle(fontSize: 12, color: c.textSecondary),
                    ),
                    const SizedBox(height: 10),
                    Container(
                      padding: const EdgeInsets.all(3),
                      decoration: BoxDecoration(
                        color: c.surfaceSubtle,
                        borderRadius: BorderRadius.circular(11),
                        border: Border.all(color: c.divider),
                      ),
                      child: Row(
                        children: [
                          for (final lvl in CruiseCasLevel.values)
                            Expanded(
                              child: GestureDetector(
                                behavior: HitTestBehavior.opaque,
                                onTap: () async {
                                  setState(() => _cruiseCasLevel = lvl);
                                  await widget.storage.setCruiseCasLevelWire(lvl.wireValue);
                                },
                                child: Container(
                                  constraints: const BoxConstraints(minHeight: 38),
                                  alignment: Alignment.center,
                                  padding: const EdgeInsets.symmetric(vertical: 7),
                                  decoration: BoxDecoration(
                                    color: _cruiseCasLevel == lvl ? c.surface : Colors.transparent,
                                    borderRadius: BorderRadius.circular(8),
                                    border: _cruiseCasLevel == lvl
                                        ? Border.all(color: c.divider)
                                        : null,
                                  ),
                                  child: Text(
                                    lvl.label,
                                    style: TextStyle(
                                      fontSize: 13,
                                      fontWeight: _cruiseCasLevel == lvl
                                          ? FontWeight.w600
                                          : FontWeight.w500,
                                      color: _cruiseCasLevel == lvl
                                          ? c.textPrimary
                                          : c.textSecondary,
                                    ),
                                  ),
                                ),
                              ),
                            ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ]),
          ] else if (showEngineSection) ...[
            _sectionLabel('音爆 · 满码参数'),
            _groupBox([
              ListTile(
                minTileHeight: 54,
                title: Text(
                  '分辨率锁定：1:1 原生输出',
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: c.textPrimary),
                ),
                subtitle: Text(
                  '本机硬件解码：${widget.decoderCaps.summaryLabel}（最高 ${widget.decoderCaps.maxFps}fps）',
                  style: TextStyle(fontSize: 12.5, color: c.textSecondary),
                ),
                trailing: Icon(Icons.lock_rounded, size: 18, color: c.accent),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 12, 16, 12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '目标帧率上限',
                      style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: c.textPrimary),
                    ),
                    const SizedBox(height: 8),
                    Row(
                      children: [
                        for (final fps in const [60, 90, 120]) ...[
                          if (fps != 60) const SizedBox(width: 8),
                          Expanded(
                            child: ChoiceChip(
                              label: Center(child: Text('${fps}fps')),
                              selected: _machConfig.targetFps == fps,
                              onSelected: (_) => _updateMachConfig(
                                _machConfig.copyWith(targetFps: fps),
                              ),
                            ),
                          ),
                        ],
                      ],
                    ),
                  ],
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 10, 16, 8),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        Text(
                          '满码率上限',
                          style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: c.textPrimary),
                        ),
                        Text(
                          '${(_machConfig.maxBitrateKbps / 1000).round()} Mbps',
                          style: TextStyle(
                            fontSize: 13.5,
                            fontWeight: FontWeight.w700,
                            color: c.accent,
                            fontFeatures: const [FontFeature.tabularFigures()],
                          ),
                        ),
                      ],
                    ),
                    Slider(
                      value: (_machConfig.maxBitrateKbps / 1000).clamp(20, 80).toDouble(),
                      min: 20,
                      max: 80,
                      divisions: 12,
                      label: '${(_machConfig.maxBitrateKbps / 1000).round()} Mbps',
                      onChanged: (v) {
                        setState(() {
                          _machConfig = _machConfig.copyWith(maxBitrateKbps: (v.round() * 1000));
                        });
                      },
                      onChangeEnd: (v) {
                        _updateMachConfig(
                          _machConfig.copyWith(maxBitrateKbps: (v.round() * 1000)),
                        );
                      },
                    ),
                  ],
                ),
              ),
              Padding(
                padding: const EdgeInsets.fromLTRB(16, 10, 16, 12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      '首选视频编码',
                      style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: c.textPrimary),
                    ),
                    const SizedBox(height: 8),
                    Wrap(
                      spacing: 8,
                      runSpacing: 6,
                      children: [
                        for (final item in const [
                          ('auto', '自动 (HEVC优先)'),
                          ('hevc', 'H.265 / HEVC'),
                          ('h264', 'H.264'),
                          ('av1', 'AV1'),
                        ])
                          ChoiceChip(
                            label: Text(item.$2),
                            selected: _machConfig.codecPreference == item.$1,
                            onSelected: (_) => _updateMachConfig(
                              _machConfig.copyWith(codecPreference: item.$1),
                            ),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
              SwitchListTile(
                title: Text(
                  '蜂窝 / 中继高流量保护提醒',
                  style: TextStyle(fontSize: 15, color: c.textPrimary),
                ),
                subtitle: Text(
                  '在 4G/5G 或公网 TURN 中继下提示预计每分钟耗流，支持一键切回巡航或限速 20M',
                  style: TextStyle(fontSize: 12.5, color: c.textSecondary),
                ),
                value: _machTrafficGuardEnabled,
                onChanged: (v) async {
                  setState(() => _machTrafficGuardEnabled = v);
                  await widget.storage.setMachTrafficGuardEnabled(v);
                  widget.onToggleMachTrafficGuard?.call(v);
                },
              ),
            ]),
          ],
          if (showAppearanceAndKeyboard) ...[
            _sectionLabel('外设与键盘'),
          _groupBox([
            Padding(
              padding: const EdgeInsets.all(14),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    '外接键盘 Cmd ↔ Ctrl 映射',
                    style: TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                      color: c.textPrimary,
                    ),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    '自动模式下，连接 macOS 电脑自动互换 Ctrl 与 Cmd，连接 Windows 保持 1:1 透传',
                    style: TextStyle(fontSize: 12.5, color: c.textSecondary),
                  ),
                  const SizedBox(height: 10),
                  Wrap(
                    spacing: 8,
                    runSpacing: 8,
                    children: [
                      for (final mode in KeyRemapMode.values)
                        ChoiceChip(
                          label: Text(mode.labelZh),
                          selected: _keyRemapMode == mode,
                          onSelected: (_) => _setKeyRemapMode(mode),
                        ),
                    ],
                  ),
                ],
              ),
            ),
          ]),
          ],
          if (showNetworkSection) ...[
            _sectionLabel('异地与网络'),
          _groupBox([
            ListTile(
              minTileHeight: 58,
              title: Text(
                'Tailscale / 异地组网状态',
                style: TextStyle(fontSize: 15, color: c.textPrimary),
              ),
              subtitle: Text(
                overlayDesc,
                style: TextStyle(fontSize: 12.5, color: c.textSecondary),
              ),
              trailing: IconButton(
                tooltip: '刷新组网状态',
                constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                onPressed: _refreshingOverlay
                    ? null
                    : () async {
                        setState(() => _refreshingOverlay = true);
                        final res = await widget.onRefreshOverlay();
                        if (!mounted) return;
                        setState(() {
                          _tailscaleIp = res.tailscaleIp;
                          _overlayIps = res.overlayIps;
                          _refreshingOverlay = false;
                        });
                      },
                icon: _refreshingOverlay
                    ? SizedBox(
                        width: 18,
                        height: 18,
                        child: CircularProgressIndicator(strokeWidth: 2, color: c.accent),
                      )
                    : Icon(Icons.refresh_rounded, color: c.textSecondary),
              ),
            ),
            ListTile(
              minTileHeight: 56,
              title: Text(
                '添加异地收藏主机',
                style: TextStyle(fontSize: 15, color: c.textPrimary),
              ),
              subtitle: Text(
                '手动收藏固定 IP 电脑到首页「我的电脑」',
                style: TextStyle(fontSize: 12.5, color: c.textSecondary),
              ),
              trailing: Icon(Icons.chevron_right_rounded, color: c.textTertiary),
              onTap: widget.onAddRemoteHost,
            ),
            SwitchListTile(
              title: Text(
                '自定义私网兼容（ZeroTier / WireGuard）',
                style: TextStyle(fontSize: 15, color: c.textPrimary),
              ),
              subtitle: Text(
                '允许连接私有虚拟网卡网段',
                style: TextStyle(fontSize: 12.5, color: c.textSecondary),
              ),
              value: _allowOverlayTun,
              onChanged: (v) {
                setState(() => _allowOverlayTun = v);
                widget.onToggleAllowOverlayTun(v);
              },
            ),
            ListTile(
              minTileHeight: 58,
              title: Text(
                '默认公网中继与网络设置',
                style: TextStyle(fontSize: 15, color: c.textPrimary),
              ),
              subtitle: Text(
                _relayUrl.isEmpty ? '未设置默认中继地址' : _relayUrl,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(fontSize: 12.5, color: c.textSecondary),
              ),
              trailing: Icon(Icons.chevron_right_rounded, color: c.textTertiary),
              onTap: _openRelayDefaultsDialog,
            ),
          ]),
          ],
          if (showRuntimeAboutSection) ...[
            _sectionLabel('运行与关于'),
          _groupBox([
            ListTile(
              minTileHeight: 58,
              title: Text(
                '后台防休眠（电池优化）',
                style: TextStyle(fontSize: 15, color: c.textPrimary),
              ),
              subtitle: Text(
                _batteryExempt ? '已允许后台保活，切应用不易断连' : '建议开启，防止锁屏或切屏中断连接',
                style: TextStyle(fontSize: 12.5, color: c.textSecondary),
              ),
              trailing: _batteryExempt
                  ? Container(
                      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                      decoration: BoxDecoration(
                        color: c.okSoft,
                        borderRadius: BorderRadius.circular(99),
                      ),
                      child: Text(
                        '已就绪',
                        style: TextStyle(
                          fontSize: 12,
                          fontWeight: FontWeight.w600,
                          color: c.ok,
                        ),
                      ),
                    )
                  : TextButton(
                      onPressed: () async {
                        final ok = await widget.onRequestBatteryExempt();
                        if (mounted) setState(() => _batteryExempt = ok);
                      },
                      child: const Text('去开启'),
                    ),
            ),
            ListTile(
              minTileHeight: 54,
              onTap: _showMobileMcpSettingsSheet,
              title: Text(
                '反向 AI 通道 (Mobile MCP)',
                style: TextStyle(fontSize: 15, color: c.textPrimary),
              ),
              subtitle: Text(
                _mobileAgentMode == MobileAgentBridgeMode.off
                    ? '默认关闭 · 开启后电脑端 Coding Agent 可反向操控手机'
                    : '模式: ${_mobileAgentMode.label} · ${_mobileAgentTiers.accessibility ? 'Tier 2 无障碍已就绪' : 'Tier 1 应用沙盒'}',
                style: TextStyle(fontSize: 12, color: c.textSecondary),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              trailing: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    _mobileAgentMode.label,
                    style: TextStyle(
                      fontSize: 13.5,
                      color: _mobileAgentMode == MobileAgentBridgeMode.off
                          ? c.textSecondary
                          : c.accentText,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(width: 4),
                  Icon(Icons.chevron_right_rounded, size: 18, color: c.textSecondary),
                ],
              ),
            ),
            ListTile(
              minTileHeight: 54,
              onTap: _showTrafficDetailsSheet,
              title: Text(
                '传输与流量统计',
                style: TextStyle(fontSize: 15, color: c.textPrimary),
              ),
              subtitle: Text(
                '本地免流 ${formatTrafficBytes(_trafficStats.lifetimeLocalTotalBytes)} · 最近 ${_trafficStats.sessions.length} 次连接',
                style: TextStyle(fontSize: 12, color: c.textSecondary),
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
              ),
              trailing: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    '外网 ${formatTrafficBytes(_trafficStats.lifetimeWanTotalBytes)}',
                    style: TextStyle(
                      fontSize: 13.5,
                      color: c.textPrimary,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(width: 4),
                  Icon(Icons.chevron_right_rounded, size: 18, color: c.textSecondary),
                ],
              ),
            ),
            ListTile(
              minTileHeight: 54,
              title: Text(
                '关于 AirDesk',
                style: TextStyle(fontSize: 15, color: c.textPrimary),
              ),
              trailing: Text(
                'v0.33.0',
                style: TextStyle(
                  fontSize: 13.5,
                  color: c.textSecondary,
                  fontWeight: FontWeight.w500,
                ),
              ),
            ),
          ]),
          ],
        ],
      );

    if (!layout.useTwoPane) {
      return Scaffold(
        appBar: AppBar(title: const Text('设置')),
        body: singlePaneList,
      );
    }

    const navItems = [
      (Icons.tune_rounded, '引擎与画质'),
      (Icons.keyboard_alt_outlined, '外设与外观'),
      (Icons.hub_outlined, '异地与网络'),
      (Icons.info_outline_rounded, '运行与关于'),
    ];

    return Scaffold(
      appBar: AppBar(title: const Text('设置')),
      body: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          SizedBox(
            width: layout.settingsNavWidth,
            child: ListView(
              padding: const EdgeInsets.fromLTRB(16, 16, 16, 24),
              children: [
                Center(
                  child: EngineModeSlashCircle(
                    mode: _engineMode,
                    diameterOverride: 208.0,
                    onSelectMode: _setEngineMode,
                  ),
                ),
                const SizedBox(height: 16),
                for (var i = 0; i < navItems.length; i++)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 4),
                    child: ListTile(
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(12),
                      ),
                      selected: _tabletNavIndex == i,
                      selectedTileColor: c.accentSoft,
                      leading: Icon(
                        navItems[i].$1,
                        size: 20,
                        color: _tabletNavIndex == i ? c.accent : c.textSecondary,
                      ),
                      title: Text(
                        navItems[i].$2,
                        style: TextStyle(
                          fontSize: 14.5,
                          fontWeight: _tabletNavIndex == i
                              ? FontWeight.w700
                              : FontWeight.w500,
                          color: _tabletNavIndex == i
                              ? c.accentText
                              : c.textPrimary,
                        ),
                      ),
                      onTap: () => setState(() => _tabletNavIndex = i),
                    ),
                  ),
              ],
            ),
          ),
          VerticalDivider(width: 1, thickness: 1, color: c.divider),
          Expanded(
            child: Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 680),
                child: singlePaneList,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

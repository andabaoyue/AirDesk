// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../../models/airdesk_models.dart';
import '../../theme/airdesk_theme.dart';

class DeviceBookSection extends StatelessWidget {
  final List<SavedHostProfile> profiles;
  final List<SavedRemoteHost> remoteHosts;
  final List<AirDeskHostInfo> discoveredHosts;
  final Map<String, RelayHostProbeStatus> relayProbeStatus;
  final Map<String, bool> profileHasToken;
  final Map<String, bool> remoteHasToken;
  final bool busy;
  final bool scanning;
  final VoidCallback onRefresh;
  final ValueChanged<SavedHostProfile> onConnect;
  final ValueChanged<SavedHostProfile> onDelete;
  final void Function(AirDeskHostInfo lanHost)? onQuickFile;
  final ValueChanged<SavedHostProfile>? onWakeOnLan;
  final ValueChanged<SavedHostProfile>? onEditMac;
  final ValueChanged<SavedRemoteHost>? onConnectRemote;
  final ValueChanged<SavedRemoteHost>? onQuickFileRemote;
  final ValueChanged<SavedRemoteHost>? onDeleteRemote;

  const DeviceBookSection({
    super.key,
    required this.profiles,
    this.remoteHosts = const [],
    required this.discoveredHosts,
    required this.relayProbeStatus,
    required this.profileHasToken,
    this.remoteHasToken = const {},
    required this.busy,
    required this.scanning,
    required this.onRefresh,
    required this.onConnect,
    required this.onDelete,
    this.onQuickFile,
    this.onWakeOnLan,
    this.onEditMac,
    this.onConnectRemote,
    this.onQuickFileRemote,
    this.onDeleteRemote,
  });

  AirDeskHostInfo? _findUsbHost(String hostId) {
    for (final h in discoveredHosts) {
      if (h.isUsb && h.hostId == hostId) return h;
    }
    return null;
  }

  AirDeskHostInfo? _findLanHost(String hostId) {
    for (final h in discoveredHosts) {
      if (!h.isUsb && h.hostId == hostId) return h;
    }
    return null;
  }

  Color _dotColor(AirDeskColors c, SmartRouteChannel channel, bool isBusy) {
    switch (channel) {
      case SmartRouteChannel.usb:
      case SmartRouteChannel.lan:
        return c.ok;
      case SmartRouteChannel.relay:
        return isBusy ? c.warn : c.accent;
      case SmartRouteChannel.offline:
        return c.textTertiary;
    }
  }

  String _humanStatus(SavedHostProfile profile, ResolvedHostRoute route) {
    switch (route.channel) {
      case SmartRouteChannel.usb:
        return 'USB 有线在线 · 点击直连';
      case SmartRouteChannel.lan:
        return '局域网在线 · 0 流量直连';
      case SmartRouteChannel.relay:
        return route.isBusy ? '公网在线 · 正在使用中' : '公网在线 · 点击连接';
      case SmartRouteChannel.offline:
        return profile.macAddress.isNotEmpty
            ? '离线 · 点右侧菜单可远程开机'
            : '离线';
    }
  }

  @override
  Widget build(BuildContext context) {
    if (profiles.isEmpty && remoteHosts.isEmpty) return const SizedBox.shrink();
    final c = context.adColors;
    final rows = <Widget>[];

    for (final profile in profiles) {
      rows.add(_buildProfileRow(context, profile));
    }
    for (final remote in remoteHosts) {
      rows.add(_buildRemoteHostRow(context, remote));
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Padding(
          padding: const EdgeInsets.only(left: 4, bottom: 4),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  '我的电脑',
                  style: TextStyle(
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                    color: c.textSecondary,
                  ),
                ),
              ),
              IconButton(
                tooltip: '刷新状态',
                constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                onPressed: scanning ? null : onRefresh,
                icon: scanning
                    ? SizedBox(
                        width: 18,
                        height: 18,
                        child: CircularProgressIndicator(
                          strokeWidth: 2,
                          color: c.accent,
                        ),
                      )
                    : Icon(Icons.refresh_rounded, size: 20, color: c.textSecondary),
              ),
            ],
          ),
        ),
        Container(
          decoration: BoxDecoration(
            color: c.surface,
            borderRadius: BorderRadius.circular(16),
            border: Border.all(color: c.divider, width: 1),
          ),
          clipBehavior: Clip.antiAlias,
          child: Column(
            children: [
              for (var i = 0; i < rows.length; i++) ...[
                rows[i],
                if (i < rows.length - 1)
                  Divider(height: 1, thickness: 1, indent: 64, color: c.divider),
              ],
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildLeadingIcon(AirDeskColors c, Color dotColor, IconData icon) {
    return SizedBox(
      width: 40,
      height: 40,
      child: Stack(
        clipBehavior: Clip.none,
        children: [
          Container(
            width: 40,
            height: 40,
            decoration: BoxDecoration(
              color: c.surfaceSubtle,
              borderRadius: BorderRadius.circular(12),
            ),
            child: Icon(icon, size: 20, color: c.textPrimary),
          ),
          Positioned(
            right: -2,
            bottom: -2,
            child: Container(
              width: 11,
              height: 11,
              decoration: BoxDecoration(
                color: dotColor,
                shape: BoxShape.circle,
                border: Border.all(color: c.surface, width: 1.8),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildProfileRow(BuildContext context, SavedHostProfile profile) {
    final c = context.adColors;
    final usb = _findUsbHost(profile.hostId);
    final lan = _findLanHost(profile.hostId);
    final relay = relayProbeStatus[profile.hostId];
    final route = resolveSmartRoutePriority(
      profile: profile,
      discoveredUsb: usb,
      discoveredLan: lan,
      relayStatus: relay,
    );
    final dotColor = _dotColor(c, route.channel, route.isBusy);
    final title = profile.hostLabel.isNotEmpty ? profile.hostLabel : profile.hostId;
    final subtitle = _humanStatus(profile, route);
    final quickFileTarget = usb ?? lan;
    final canWol = profile.macAddress.isNotEmpty &&
        (!route.isOnline || route.channel == SmartRouteChannel.relay);

    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: busy ? null : () => onConnect(profile),
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 68),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(14, 12, 6, 12),
            child: Row(
              children: [
                _buildLeadingIcon(c, dotColor, Icons.desktop_windows_rounded),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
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
                        style: TextStyle(
                          fontSize: 13,
                          color: route.isOnline ? c.textSecondary : c.textTertiary,
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 4),
                IconButton(
                  tooltip: '更多操作',
                  constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                  onPressed: busy
                      ? null
                      : () => _showProfileActionsSheet(
                            context,
                            profile: profile,
                            quickFileTarget: quickFileTarget,
                            canWol: canWol,
                          ),
                  icon: Icon(Icons.more_horiz_rounded, color: c.textSecondary),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  Widget _buildRemoteHostRow(BuildContext context, SavedRemoteHost remote) {
    final c = context.adColors;
    final hasTok = remoteHasToken['${remote.ip}:${remote.port}'] == true;
    final title = remote.label.isNotEmpty ? remote.label : remote.ip;

    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: (busy || onConnectRemote == null) ? null : () => onConnectRemote!(remote),
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 68),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(14, 12, 6, 12),
            child: Row(
              children: [
                _buildLeadingIcon(c, hasTok ? c.accent : c.textTertiary, Icons.public_rounded),
                const SizedBox(width: 12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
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
                        hasTok ? '异地收藏 · 已记住凭证，点击直连' : '异地收藏 · ${remote.ip}',
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(fontSize: 13, color: c.textSecondary),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: 4),
                IconButton(
                  tooltip: '更多操作',
                  constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                  onPressed: busy ? null : () => _showRemoteActionsSheet(context, remote),
                  icon: Icon(Icons.more_horiz_rounded, color: c.textSecondary),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }

  void _showProfileActionsSheet(
    BuildContext context, {
    required SavedHostProfile profile,
    required AirDeskHostInfo? quickFileTarget,
    required bool canWol,
  }) {
    final c = context.adColors;
    final title = profile.hostLabel.isNotEmpty ? profile.hostLabel : profile.hostId;
    showModalBottomSheet<void>(
      context: context,
      builder: (sheetCtx) {
        return SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(20, 4, 20, 8),
                  child: Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.w700,
                      color: c.textPrimary,
                    ),
                  ),
                ),
                ListTile(
                  minTileHeight: 52,
                  leading: Icon(Icons.play_arrow_rounded, color: c.accentText),
                  title: Text('连接这台电脑', style: TextStyle(color: c.textPrimary, fontSize: 15)),
                  onTap: () {
                    Navigator.of(sheetCtx).pop();
                    onConnect(profile);
                  },
                ),
                if (quickFileTarget != null && onQuickFile != null)
                  ListTile(
                    minTileHeight: 52,
                    leading: Icon(Icons.swap_horiz_rounded, color: c.textPrimary),
                    title: Text('传文件', style: TextStyle(color: c.textPrimary, fontSize: 15)),
                    onTap: () {
                      Navigator.of(sheetCtx).pop();
                      onQuickFile!(quickFileTarget);
                    },
                  ),
                if (canWol && onWakeOnLan != null)
                  ListTile(
                    minTileHeight: 52,
                    leading: Icon(Icons.power_settings_new_rounded, color: c.warn),
                    title: Text('远程开机 (WoL)', style: TextStyle(color: c.textPrimary, fontSize: 15)),
                    onTap: () {
                      Navigator.of(sheetCtx).pop();
                      onWakeOnLan!(profile);
                    },
                  ),
                if (onEditMac != null)
                  ListTile(
                    minTileHeight: 52,
                    leading: Icon(Icons.settings_ethernet_rounded, color: c.textSecondary),
                    title: Text('设置唤醒 MAC 地址', style: TextStyle(color: c.textPrimary, fontSize: 15)),
                    subtitle: Text(
                      profile.macAddress.isEmpty ? '未设置' : profile.macAddress,
                      style: TextStyle(color: c.textSecondary, fontSize: 12.5),
                    ),
                    onTap: () {
                      Navigator.of(sheetCtx).pop();
                      onEditMac!(profile);
                    },
                  ),
                ListTile(
                  minTileHeight: 52,
                  leading: Icon(Icons.info_outline_rounded, color: c.textSecondary),
                  title: Text('查看连接信息', style: TextStyle(color: c.textPrimary, fontSize: 15)),
                  onTap: () {
                    Navigator.of(sheetCtx).pop();
                    _showConnectionInfoDialog(context, profile);
                  },
                ),
                Divider(height: 1, color: c.divider),
                ListTile(
                  minTileHeight: 52,
                  leading: Icon(Icons.delete_outline_rounded, color: c.danger),
                  title: Text('移出我的电脑', style: TextStyle(color: c.danger, fontSize: 15)),
                  onTap: () {
                    Navigator.of(sheetCtx).pop();
                    onDelete(profile);
                  },
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  void _showRemoteActionsSheet(BuildContext context, SavedRemoteHost remote) {
    final c = context.adColors;
    final title = remote.label.isNotEmpty ? remote.label : remote.ip;
    showModalBottomSheet<void>(
      context: context,
      builder: (sheetCtx) {
        return SafeArea(
          top: false,
          child: Padding(
            padding: const EdgeInsets.only(bottom: 8),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.fromLTRB(20, 4, 20, 8),
                  child: Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.w700,
                      color: c.textPrimary,
                    ),
                  ),
                ),
                if (onConnectRemote != null)
                  ListTile(
                    minTileHeight: 52,
                    leading: Icon(Icons.play_arrow_rounded, color: c.accentText),
                    title: Text('连接这台电脑', style: TextStyle(color: c.textPrimary, fontSize: 15)),
                    onTap: () {
                      Navigator.of(sheetCtx).pop();
                      onConnectRemote!(remote);
                    },
                  ),
                if (onQuickFileRemote != null)
                  ListTile(
                    minTileHeight: 52,
                    leading: Icon(Icons.swap_horiz_rounded, color: c.textPrimary),
                    title: Text('传文件', style: TextStyle(color: c.textPrimary, fontSize: 15)),
                    onTap: () {
                      Navigator.of(sheetCtx).pop();
                      onQuickFileRemote!(remote);
                    },
                  ),
                if (onDeleteRemote != null) ...[
                  Divider(height: 1, color: c.divider),
                  ListTile(
                    minTileHeight: 52,
                    leading: Icon(Icons.delete_outline_rounded, color: c.danger),
                    title: Text('移出我的电脑', style: TextStyle(color: c.danger, fontSize: 15)),
                    onTap: () {
                      Navigator.of(sheetCtx).pop();
                      onDeleteRemote!(remote);
                    },
                  ),
                ],
              ],
            ),
          ),
        );
      },
    );
  }

  void _showConnectionInfoDialog(BuildContext context, SavedHostProfile profile) {
    final c = context.adColors;
    final hasTok = profileHasToken[profile.hostId] == true;
    showDialog<void>(
      context: context,
      builder: (ctx) {
        Widget row(String k, String v) {
          return Padding(
            padding: const EdgeInsets.symmetric(vertical: 5),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                SizedBox(
                  width: 84,
                  child: Text(k, style: TextStyle(fontSize: 13, color: c.textSecondary)),
                ),
                Expanded(
                  child: SelectableText(
                    v.isEmpty ? '未记录' : v,
                    style: TextStyle(
                      fontSize: 13,
                      color: c.textPrimary,
                      fontFamily: 'monospace',
                    ),
                  ),
                ),
              ],
            ),
          );
        }

        return AlertDialog(
          title: Text(
            profile.hostLabel.isNotEmpty ? profile.hostLabel : '连接信息',
            style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700, color: c.textPrimary),
          ),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              row('主机 ID', profile.hostId),
              row(
                '局域网地址',
                profile.lastLanIp.isNotEmpty ? '${profile.lastLanIp}:${profile.lastLanPort}' : '',
              ),
              row('公网中继', profile.relayUrl),
              row('唤醒 MAC', profile.macAddress),
              row('免密凭证', hasTok ? '已记住' : '未保存'),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(),
              child: const Text('关闭'),
            ),
          ],
        );
      },
    );
  }
}

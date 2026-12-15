// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../../theme/airdesk_theme.dart';

class ConnectNewHostSheet extends StatefulWidget {
  final TextEditingController ipCtrl;
  final TextEditingController pinCtrl;
  final TextEditingController relayUrlCtrl;
  final TextEditingController relayPinCtrl;
  final TextEditingController relayHostIdCtrl;
  final TextEditingController relayPasswordCtrl;
  final TextEditingController customIceCtrl;
  final TextEditingController manualRelayTokenCtrl;
  final int initialMode; // 0: LAN / IP, 1: Public Relay
  final bool relayHasToken;
  final bool relayUsePasswordAuth;
  final bool forceTurnRelay;
  final bool showManualTokenInput;
  final bool busy;
  final VoidCallback onScanQr;
  final Future<bool> Function() onPasteSmart;
  final Future<bool> Function(String rawToken) onApplyManualToken;
  final ValueChanged<String> onIpChanged;
  final VoidCallback onConnectManual;
  final VoidCallback onUsbConnect;
  final VoidCallback onLanFileTransfer;
  final VoidCallback onAddRemoteHost;
  final ValueChanged<String> onRelayUrlChanged;
  final ValueChanged<bool> onRelayAuthModeChanged;
  final ValueChanged<String> onCustomIceChanged;
  final ValueChanged<bool> onForceTurnChanged;
  final VoidCallback onConnectRelayToken;
  final VoidCallback onConnectRelayCredential;

  const ConnectNewHostSheet({
    super.key,
    required this.ipCtrl,
    required this.pinCtrl,
    required this.relayUrlCtrl,
    required this.relayPinCtrl,
    required this.relayHostIdCtrl,
    required this.relayPasswordCtrl,
    required this.customIceCtrl,
    required this.manualRelayTokenCtrl,
    this.initialMode = 0,
    required this.relayHasToken,
    required this.relayUsePasswordAuth,
    required this.forceTurnRelay,
    required this.showManualTokenInput,
    required this.busy,
    required this.onScanQr,
    required this.onPasteSmart,
    required this.onApplyManualToken,
    required this.onIpChanged,
    required this.onConnectManual,
    required this.onUsbConnect,
    required this.onLanFileTransfer,
    required this.onAddRemoteHost,
    required this.onRelayUrlChanged,
    required this.onRelayAuthModeChanged,
    required this.onCustomIceChanged,
    required this.onForceTurnChanged,
    required this.onConnectRelayToken,
    required this.onConnectRelayCredential,
  });

  @override
  State<ConnectNewHostSheet> createState() => _ConnectNewHostSheetState();
}

class _ConnectNewHostSheetState extends State<ConnectNewHostSheet> {
  late int _mode;
  late bool _usePasswordAuth;
  late bool _forceTurn;
  late bool _showManualToken;
  bool _showAdvancedNet = false;

  @override
  void initState() {
    super.initState();
    _mode = widget.initialMode;
    _usePasswordAuth = widget.relayUsePasswordAuth;
    _forceTurn = widget.forceTurnRelay;
    _showManualToken = widget.showManualTokenInput;
  }

  Widget _buildSegmentToggle({
    required List<String> labels,
    required int selectedIndex,
    required ValueChanged<int> onChanged,
  }) {
    final c = context.adColors;
    return Container(
      padding: const EdgeInsets.all(3),
      decoration: BoxDecoration(
        color: c.surfaceSubtle,
        borderRadius: BorderRadius.circular(12),
      ),
      child: Row(
        children: List.generate(labels.length, (i) {
          final selected = selectedIndex == i;
          return Expanded(
            child: InkWell(
              borderRadius: BorderRadius.circular(9),
              onTap: () => onChanged(i),
              child: Container(
                constraints: const BoxConstraints(minHeight: 40),
                alignment: Alignment.center,
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
                decoration: BoxDecoration(
                  color: selected ? c.surface : Colors.transparent,
                  borderRadius: BorderRadius.circular(9),
                  border: selected ? Border.all(color: c.divider) : null,
                ),
                child: Text(
                  labels[i],
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: 13.5,
                    fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                    color: selected ? c.textPrimary : c.textSecondary,
                  ),
                ),
              ),
            ),
          );
        }),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final c = context.adColors;
    final bottomInset = MediaQuery.of(context).viewInsets.bottom;

    return SafeArea(
      top: false,
      child: Padding(
        padding: EdgeInsets.only(bottom: bottomInset),
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(16, 0, 16, 20),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  Expanded(
                    child: Text(
                      '连接新电脑',
                      style: TextStyle(
                        fontSize: 18,
                        fontWeight: FontWeight.w700,
                        color: c.textPrimary,
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: '关闭',
                    constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
                    onPressed: () => Navigator.of(context).pop(),
                    icon: Icon(Icons.close_rounded, color: c.textSecondary),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              // Quick actions group
              Container(
                decoration: BoxDecoration(
                  color: c.surfaceSubtle,
                  borderRadius: BorderRadius.circular(14),
                  border: Border.all(color: c.divider),
                ),
                clipBehavior: Clip.antiAlias,
                child: Column(
                  children: [
                    ListTile(
                      minTileHeight: 56,
                      leading: Icon(Icons.qr_code_scanner_rounded, color: c.accentText),
                      title: Row(
                        children: [
                          Flexible(
                            child: Text(
                              '扫电脑二维码',
                              style: TextStyle(
                                fontSize: 15,
                                fontWeight: FontWeight.w600,
                                color: c.textPrimary,
                              ),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Container(
                            padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
                            decoration: BoxDecoration(
                              color: c.accentSoft,
                              borderRadius: BorderRadius.circular(6),
                            ),
                            child: Text(
                              '推荐',
                              style: TextStyle(
                                fontSize: 11,
                                fontWeight: FontWeight.w600,
                                color: c.accentText,
                              ),
                            ),
                          ),
                        ],
                      ),
                      subtitle: Text(
                        '自动识别局域网、异地或公网连接信息',
                        style: TextStyle(fontSize: 12.5, color: c.textSecondary),
                      ),
                      trailing: Icon(Icons.chevron_right_rounded, color: c.textTertiary),
                      onTap: widget.busy
                          ? null
                          : () {
                              Navigator.of(context).pop();
                              widget.onScanQr();
                            },
                    ),
                    Divider(height: 1, indent: 56, color: c.divider),
                    ListTile(
                      minTileHeight: 56,
                      leading: Icon(Icons.content_paste_go_rounded, color: c.textPrimary),
                      title: Text(
                        '粘贴连接口令或链接',
                        style: TextStyle(
                          fontSize: 15,
                          fontWeight: FontWeight.w600,
                          color: c.textPrimary,
                        ),
                      ),
                      subtitle: Text(
                        '支持分享口令、局域网链接或 IP 地址',
                        style: TextStyle(fontSize: 12.5, color: c.textSecondary),
                      ),
                      trailing: Icon(Icons.chevron_right_rounded, color: c.textTertiary),
                      onTap: widget.busy
                          ? null
                          : () async {
                              final prevRelay = widget.relayUrlCtrl.text.trim();
                              final ok = await widget.onPasteSmart();
                              if (!mounted) return;
                              if (!ok) {
                                setState(() => _showManualToken = true);
                              } else {
                                final nextRelay = widget.relayUrlCtrl.text.trim();
                                if (nextRelay.isNotEmpty && nextRelay != prevRelay) {
                                  setState(() => _mode = 1);
                                }
                              }
                            },
                    ),
                  ],
                ),
              ),
              if (_showManualToken) ...[
                const SizedBox(height: 10),
                Row(
                  children: [
                    Expanded(
                      child: TextField(
                        controller: widget.manualRelayTokenCtrl,
                        decoration: const InputDecoration(
                          hintText: '粘贴分享口令或连接地址',
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                    FilledButton(
                      onPressed: widget.busy
                          ? null
                          : () async {
                              final ok = await widget.onApplyManualToken(
                                widget.manualRelayTokenCtrl.text.trim(),
                              );
                              if (!mounted) return;
                              if (ok) {
                                setState(() {
                                  _showManualToken = false;
                                  _mode = 1;
                                });
                              }
                            },
                      child: const Text('导入'),
                    ),
                  ],
                ),
              ],
              const SizedBox(height: 18),
              Text(
                '手动输入连接',
                style: TextStyle(
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                  color: c.textSecondary,
                ),
              ),
              const SizedBox(height: 8),
              _buildSegmentToggle(
                labels: const ['局域网 / 异地 IP', '公网中继'],
                selectedIndex: _mode,
                onChanged: (i) => setState(() => _mode = i),
              ),
              const SizedBox(height: 12),
              if (_mode == 0) ...[
                TextField(
                  controller: widget.ipCtrl,
                  onChanged: widget.onIpChanged,
                  decoration: const InputDecoration(
                    labelText: '电脑 IP 地址',
                    hintText: '例如 192.168.1.10 或 100.x.x.x',
                  ),
                ),
                const SizedBox(height: 10),
                TextField(
                  controller: widget.pinCtrl,
                  keyboardType: TextInputType.number,
                  decoration: const InputDecoration(
                    labelText: '6 位配对码（选填，已信任可留空）',
                    hintText: '输入电脑端显示的 6 位数字',
                  ),
                ),
                const SizedBox(height: 14),
                SizedBox(
                  width: double.infinity,
                  child: FilledButton(
                    onPressed: widget.busy
                        ? null
                        : () {
                            Navigator.of(context).pop();
                            widget.onConnectManual();
                          },
                    child: const Text('连接电脑'),
                  ),
                ),
                const SizedBox(height: 10),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    OutlinedButton.icon(
                      onPressed: widget.busy
                          ? null
                          : () {
                              Navigator.of(context).pop();
                              widget.onUsbConnect();
                            },
                      icon: const Icon(Icons.usb_rounded, size: 18),
                      label: const Text('USB 有线直连'),
                    ),
                    OutlinedButton.icon(
                      onPressed: widget.busy
                          ? null
                          : () {
                              Navigator.of(context).pop();
                              widget.onLanFileTransfer();
                            },
                      icon: const Icon(Icons.swap_horiz_rounded, size: 18),
                      label: const Text('局域网传文件'),
                    ),
                    OutlinedButton.icon(
                      onPressed: widget.busy
                          ? null
                          : () {
                              Navigator.of(context).pop();
                              widget.onAddRemoteHost();
                            },
                      icon: const Icon(Icons.bookmark_add_outlined, size: 18),
                      label: const Text('收藏异地主机'),
                    ),
                  ],
                ),
              ] else ...[
                TextField(
                  controller: widget.relayUrlCtrl,
                  onChanged: widget.onRelayUrlChanged,
                  decoration: const InputDecoration(
                    labelText: '中继服务地址',
                    hintText: '例如 https://relay.example.com',
                  ),
                ),
                const SizedBox(height: 10),
                _buildSegmentToggle(
                  labels: const ['6 位配对码', '主机 ID + 密码'],
                  selectedIndex: _usePasswordAuth ? 1 : 0,
                  onChanged: (i) {
                    final next = i == 1;
                    setState(() => _usePasswordAuth = next);
                    widget.onRelayAuthModeChanged(next);
                  },
                ),
                const SizedBox(height: 10),
                if (!_usePasswordAuth)
                  TextField(
                    controller: widget.relayPinCtrl,
                    keyboardType: TextInputType.number,
                    decoration: const InputDecoration(
                      labelText: '6 位配对码',
                      hintText: '输入电脑端公网配对码',
                    ),
                  )
                else ...[
                  TextField(
                    controller: widget.relayHostIdCtrl,
                    decoration: const InputDecoration(
                      labelText: '主机 ID',
                      hintText: '输入电脑端固定主机 ID',
                    ),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    controller: widget.relayPasswordCtrl,
                    obscureText: true,
                    decoration: const InputDecoration(
                      labelText: '连接密码',
                      hintText: '输入无人值守密码',
                    ),
                  ),
                ],
                const SizedBox(height: 8),
                InkWell(
                  borderRadius: BorderRadius.circular(10),
                  onTap: () => setState(() => _showAdvancedNet = !_showAdvancedNet),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 4),
                    child: Row(
                      children: [
                        Text(
                          '高级网络选项',
                          style: TextStyle(
                            fontSize: 13.5,
                            fontWeight: FontWeight.w600,
                            color: c.textSecondary,
                          ),
                        ),
                        const Spacer(),
                        Icon(
                          _showAdvancedNet ? Icons.expand_less_rounded : Icons.expand_more_rounded,
                          color: c.textSecondary,
                        ),
                      ],
                    ),
                  ),
                ),
                if (_showAdvancedNet) ...[
                  TextField(
                    controller: widget.customIceCtrl,
                    onChanged: widget.onCustomIceChanged,
                    decoration: const InputDecoration(
                      labelText: '自定义 STUN/TURN 服务器（选填）',
                      hintText: '多个地址用逗号分隔',
                    ),
                  ),
                  const SizedBox(height: 6),
                  SwitchListTile(
                    contentPadding: EdgeInsets.zero,
                    title: Text(
                      '强制走中继兜底',
                      style: TextStyle(fontSize: 14, color: c.textPrimary),
                    ),
                    subtitle: Text(
                      '复杂网络直连失败时开启',
                      style: TextStyle(fontSize: 12.5, color: c.textSecondary),
                    ),
                    value: _forceTurn,
                    onChanged: (v) {
                      setState(() => _forceTurn = v);
                      widget.onForceTurnChanged(v);
                    },
                  ),
                ],
                const SizedBox(height: 12),
                if (widget.relayHasToken) ...[
                  SizedBox(
                    width: double.infinity,
                    child: FilledButton(
                      onPressed: widget.busy
                          ? null
                          : () {
                              Navigator.of(context).pop();
                              widget.onConnectRelayToken();
                            },
                      child: const Text('免密连接'),
                    ),
                  ),
                  const SizedBox(height: 8),
                  SizedBox(
                    width: double.infinity,
                    child: OutlinedButton(
                      onPressed: widget.busy
                          ? null
                          : () {
                              Navigator.of(context).pop();
                              widget.onConnectRelayCredential();
                            },
                      child: Text(_usePasswordAuth ? '改用主机 ID + 密码连接' : '改用配对码连接'),
                    ),
                  ),
                ] else
                  SizedBox(
                    width: double.infinity,
                    child: FilledButton(
                      onPressed: widget.busy
                          ? null
                          : () {
                              Navigator.of(context).pop();
                              widget.onConnectRelayCredential();
                            },
                      child: const Text('连接电脑'),
                    ),
                  ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

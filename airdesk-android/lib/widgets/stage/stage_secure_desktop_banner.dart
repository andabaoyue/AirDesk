// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../../theme/airdesk_theme.dart';

class StageSecureDesktopBanner extends StatelessWidget {
  final bool elevatedConnected;
  final bool controlEnabled;
  final VoidCallback onSendEsc;
  final VoidCallback onSendAltY;

  const StageSecureDesktopBanner({
    super.key,
    required this.elevatedConnected,
    required this.controlEnabled,
    required this.onSendEsc,
    required this.onSendAltY,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.adColors;
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 520),
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
        decoration: BoxDecoration(
          color: const Color(0xF016171B),
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: const Color(0x33FFFFFF), width: 1),
          boxShadow: const [BoxShadow(color: Colors.black54, blurRadius: 12)],
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(Icons.shield_outlined, color: c.warn, size: 19),
                const SizedBox(width: 8),
                const Expanded(
                  child: Text(
                    '电脑正在等待系统确认（UAC）或已锁屏，画面暂停',
                    style: TextStyle(
                      color: Color(0xFFF3F4F6),
                      fontSize: 13.5,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ],
            ),
            const SizedBox(height: 8),
            if (elevatedConnected && controlEnabled)
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: [
                  SizedBox(
                    height: 48,
                    child: OutlinedButton(
                      style: OutlinedButton.styleFrom(
                        side: const BorderSide(color: Color(0x33FFFFFF)),
                        foregroundColor: const Color(0xFFF3F4F6),
                        padding: const EdgeInsets.symmetric(horizontal: 16),
                      ),
                      onPressed: onSendEsc,
                      child: const Text('Esc 取消', style: TextStyle(fontSize: 13)),
                    ),
                  ),
                  const SizedBox(width: 10),
                  SizedBox(
                    height: 48,
                    child: FilledButton(
                      style: FilledButton.styleFrom(
                        backgroundColor: c.ok,
                        foregroundColor: Colors.black,
                        padding: const EdgeInsets.symmetric(horizontal: 16),
                      ),
                      onPressed: onSendAltY,
                      child: const Text(
                        'Alt+Y 允许',
                        style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
                      ),
                    ),
                  ),
                ],
              )
            else
              Text(
                elevatedConnected
                    ? '当前为只读模式，请在电脑端确认或开启操控'
                    : '请在电脑端确认，或开启电脑端提权服务后再操作',
                style: const TextStyle(
                  color: Color(0xFF9CA3AF),
                  fontSize: 12,
                  height: 1.35,
                ),
              ),
          ],
        ),
      ),
    );
  }
}

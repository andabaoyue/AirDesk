import 'dart:convert';
// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

class ShortcutBarItem {
  final String id;
  final String label;
  final List<String> codes;
  final bool visible;

  const ShortcutBarItem({
    required this.id,
    required this.label,
    required this.codes,
    this.visible = true,
  });

  ShortcutBarItem copyWith({
    String? id,
    String? label,
    List<String>? codes,
    bool? visible,
  }) {
    return ShortcutBarItem(
      id: id ?? this.id,
      label: label ?? this.label,
      codes: codes ?? this.codes,
      visible: visible ?? this.visible,
    );
  }

  Map<String, dynamic> toJson() => {
        'id': id,
        'label': label,
        'codes': codes,
        'visible': visible,
      };

  factory ShortcutBarItem.fromJson(Map<String, dynamic> j) {
    final rawCodes = j['codes'];
    final codes = <String>[];
    if (rawCodes is List) {
      for (final c in rawCodes) {
        final s = c.toString().trim();
        if (s.isNotEmpty) codes.add(s);
      }
    }
    return ShortcutBarItem(
      id: (j['id'] ?? '').toString().trim(),
      label: (j['label'] ?? '').toString().trim(),
      codes: codes,
      visible: j['visible'] != false,
    );
  }

  @override
  bool operator ==(Object other) {
    if (identical(this, other)) return true;
    if (other is! ShortcutBarItem || other.runtimeType != runtimeType) return false;
    if (id != other.id || label != other.label || visible != other.visible) return false;
    if (codes.length != other.codes.length) return false;
    for (var i = 0; i < codes.length; i++) {
      if (codes[i] != other.codes[i]) return false;
    }
    return true;
  }

  @override
  int get hashCode => Object.hash(id, label, visible, Object.hashAll(codes));
}

const List<ShortcutBarItem> defaultShortcutBarItems = [
  ShortcutBarItem(id: 'esc', label: 'Esc', codes: ['Escape']),
  ShortcutBarItem(id: 'copy', label: 'Ctrl+C', codes: ['ControlLeft', 'KeyC']),
  ShortcutBarItem(id: 'paste', label: 'Ctrl+V', codes: ['ControlLeft', 'KeyV']),
  ShortcutBarItem(id: 'undo', label: 'Ctrl+Z', codes: ['ControlLeft', 'KeyZ']),
  ShortcutBarItem(id: 'alt_tab', label: 'Alt+Tab', codes: ['AltLeft', 'Tab']),
  ShortcutBarItem(id: 'win_d', label: 'Win+D', codes: ['MetaLeft', 'KeyD']),
  ShortcutBarItem(id: 'win_space', label: 'Win+Space', codes: ['MetaLeft', 'Space']),
  ShortcutBarItem(id: 'enter', label: 'Enter', codes: ['Enter']),
  ShortcutBarItem(id: 'backspace', label: 'Bksp', codes: ['Backspace']),
];

String encodeShortcutItemsJson(List<ShortcutBarItem> items) {
  return jsonEncode(items.map((e) => e.toJson()).toList());
}

List<ShortcutBarItem> decodeShortcutItemsJson(String? raw) {
  if (raw == null || raw.trim().isEmpty) {
    return List<ShortcutBarItem>.from(defaultShortcutBarItems);
  }
  try {
    final decoded = jsonDecode(raw);
    if (decoded is! List) {
      return List<ShortcutBarItem>.from(defaultShortcutBarItems);
    }
    final parsed = decoded
        .whereType<Map<String, dynamic>>()
        .map(ShortcutBarItem.fromJson)
        .where((item) => item.id.isNotEmpty && item.label.isNotEmpty && item.codes.isNotEmpty)
        .toList();
    if (parsed.isEmpty) {
      return List<ShortcutBarItem>.from(defaultShortcutBarItems);
    }
    return parsed;
  } catch (_) {
    return List<ShortcutBarItem>.from(defaultShortcutBarItems);
  }
}

class StageShortcutBar extends StatelessWidget {
  final List<ShortcutBarItem> items;
  final bool expanded;
  final bool controlEnabled;
  final ValueChanged<bool> onToggleExpanded;
  final ValueChanged<List<String>> onTriggerCombo;
  final VoidCallback onEdit;

  const StageShortcutBar({
    super.key,
    required this.items,
    required this.expanded,
    required this.controlEnabled,
    required this.onToggleExpanded,
    required this.onTriggerCombo,
    required this.onEdit,
  });

  @override
  Widget build(BuildContext context) {
    if (!expanded) {
      return Listener(
        behavior: HitTestBehavior.opaque,
        onPointerDown: (_) {},
        child: GestureDetector(
          onTap: () {
            HapticFeedback.selectionClick();
            onToggleExpanded(true);
          },
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
            decoration: BoxDecoration(
              color: const Color(0xCC0F172A),
              borderRadius: BorderRadius.circular(18),
              border: Border.all(color: const Color(0xFF334155)),
              boxShadow: const [BoxShadow(color: Colors.black45, blurRadius: 6)],
            ),
            child: const Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(Icons.keyboard_command_key_rounded, size: 14, color: Color(0xFF93C5FD)),
                SizedBox(width: 4),
                Text(
                  '快捷',
                  style: TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: Color(0xFFE2E8F0)),
                ),
                SizedBox(width: 2),
                Icon(Icons.chevron_right_rounded, size: 15, color: Color(0xFF94A3B8)),
              ],
            ),
          ),
        ),
      );
    }

    final visibleItems = items.where((e) => e.visible).toList();

    return Listener(
      behavior: HitTestBehavior.opaque,
      onPointerDown: (_) {},
      child: Container(
        height: 36,
        padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 3),
        decoration: BoxDecoration(
          color: const Color(0xD90B1220),
          borderRadius: BorderRadius.circular(18),
          border: Border.all(color: const Color(0xFF334155)),
          boxShadow: const [BoxShadow(color: Colors.black54, blurRadius: 8)],
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            InkWell(
              borderRadius: BorderRadius.circular(12),
              onTap: () {
                HapticFeedback.selectionClick();
                onToggleExpanded(false);
              },
              child: const Padding(
                padding: EdgeInsets.symmetric(horizontal: 5, vertical: 4),
                child: Icon(Icons.chevron_left_rounded, size: 16, color: Color(0xFF94A3B8)),
              ),
            ),
            Flexible(
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: visibleItems.map((item) {
                    return Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 2.5),
                      child: InkWell(
                        borderRadius: BorderRadius.circular(10),
                        onTap: controlEnabled
                            ? () {
                                HapticFeedback.selectionClick();
                                onTriggerCombo(item.codes);
                              }
                            : null,
                        child: Container(
                          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                          decoration: BoxDecoration(
                            color: controlEnabled ? const Color(0xFF1E293B) : const Color(0xFF111827),
                            borderRadius: BorderRadius.circular(10),
                            border: Border.all(
                              color: controlEnabled ? const Color(0xFF475569) : const Color(0xFF1F2937),
                            ),
                          ),
                          child: Text(
                            item.label,
                            style: TextStyle(
                              fontSize: 11.5,
                              fontFamily: 'monospace',
                              fontWeight: FontWeight.w600,
                              color: controlEnabled ? const Color(0xFFF1F5F9) : const Color(0xFF64748B),
                            ),
                          ),
                        ),
                      ),
                    );
                  }).toList(),
                ),
              ),
            ),
            InkWell(
              borderRadius: BorderRadius.circular(12),
              onTap: onEdit,
              child: const Padding(
                padding: EdgeInsets.symmetric(horizontal: 6, vertical: 4),
                child: Icon(Icons.tune_rounded, size: 15, color: Color(0xFF93C5FD)),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

const List<(String, String)> _shortcutModifiers = [
  ('ControlLeft', 'Ctrl'),
  ('AltLeft', 'Alt'),
  ('ShiftLeft', 'Shift'),
  ('MetaLeft', 'Win'),
];

const List<(String, String)> _shortcutPrimaryKeys = [
  ('', '无（仅修饰键）'),
  ('KeyA', 'A'),
  ('KeyC', 'C'),
  ('KeyD', 'D'),
  ('KeyE', 'E'),
  ('KeyF', 'F'),
  ('KeyL', 'L'),
  ('KeyR', 'R'),
  ('KeyS', 'S'),
  ('KeyT', 'T'),
  ('KeyV', 'V'),
  ('KeyW', 'W'),
  ('KeyX', 'X'),
  ('KeyY', 'Y'),
  ('KeyZ', 'Z'),
  ('Tab', 'Tab'),
  ('Enter', 'Enter'),
  ('Escape', 'Esc'),
  ('Space', 'Space'),
  ('Backspace', 'Bksp'),
  ('Delete', 'Del'),
  ('F2', 'F2'),
  ('F4', 'F4'),
  ('F5', 'F5'),
  ('F11', 'F11'),
  ('F12', 'F12'),
  ('ArrowUp', '↑'),
  ('ArrowDown', '↓'),
  ('ArrowLeft', '←'),
  ('ArrowRight', '→'),
];

String formatShortcutCodes(List<String> codes) {
  final parts = <String>[];
  for (final code in codes) {
    final mod = _shortcutModifiers.where((e) => e.$1 == code);
    if (mod.isNotEmpty) {
      parts.add(mod.first.$2);
      continue;
    }
    final key = _shortcutPrimaryKeys.where((e) => e.$1 == code && e.$1.isNotEmpty);
    if (key.isNotEmpty) {
      parts.add(key.first.$2);
      continue;
    }
    parts.add(code);
  }
  return parts.join('+');
}

ShortcutBarItem? buildCustomShortcutItem({
  required Set<String> modifiers,
  required String primaryKey,
  required String customLabel,
  required String id,
}) {
  final codes = <String>[];
  for (final m in _shortcutModifiers) {
    if (modifiers.contains(m.$1)) {
      codes.add(m.$1);
    }
  }
  if (codes.length > 2) {
    codes.removeRange(2, codes.length);
  }
  final cleanKey = primaryKey.trim();
  if (cleanKey.isNotEmpty) {
    codes.add(cleanKey);
  }
  if (codes.isEmpty) return null;

  final autoLabel = formatShortcutCodes(codes);
  final trimmedLabel = customLabel.trim();
  return ShortcutBarItem(
    id: id,
    label: trimmedLabel.isNotEmpty ? trimmedLabel : autoLabel,
    codes: codes,
    visible: true,
  );
}

Future<List<ShortcutBarItem>?> showShortcutBarEditorDialog(
  BuildContext context,
  List<ShortcutBarItem> initialItems,
) async {
  var working = List<ShortcutBarItem>.from(initialItems);
  final selectedMods = <String>{};
  var selectedKey = '';
  final labelCtrl = TextEditingController();

  try {
    return await showDialog<List<ShortcutBarItem>>(
      context: context,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, setLocal) {
          final previewCodes = <String>[
            for (final m in _shortcutModifiers)
              if (selectedMods.contains(m.$1)) m.$1,
            if (selectedKey.isNotEmpty) selectedKey,
          ];
          final previewText = previewCodes.isEmpty
              ? '请先选择修饰键或主键（例如只选 Win 可单按 Win 键）'
              : '实际发送：${formatShortcutCodes(previewCodes)}';

          void addCustom() {
            final item = buildCustomShortcutItem(
              modifiers: selectedMods,
              primaryKey: selectedKey,
              customLabel: labelCtrl.text,
              id: 'custom_${DateTime.now().millisecondsSinceEpoch}_${working.length}',
            );
            if (item == null) return;
            setLocal(() {
              working.add(item);
              selectedMods.clear();
              selectedKey = '';
              labelCtrl.clear();
            });
          }

          return AlertDialog(
            backgroundColor: const Color(0xFF0F172A),
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(16),
              side: const BorderSide(color: Color(0xFF334155)),
            ),
            title: Row(
              children: [
                const Expanded(
                  child: Text('编辑快捷组合键条', style: TextStyle(fontSize: 15.5)),
                ),
                TextButton(
                  onPressed: () {
                    setLocal(() {
                      working = List<ShortcutBarItem>.from(defaultShortcutBarItems);
                    });
                  },
                  child: const Text('恢复默认', style: TextStyle(fontSize: 12)),
                ),
              ],
            ),
            content: SizedBox(
              width: 380,
              child: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    ...List.generate(working.length, (i) {
                      final item = working[i];
                      return Container(
                        margin: const EdgeInsets.only(bottom: 5),
                        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                        decoration: BoxDecoration(
                          color: const Color(0xFF141D2B),
                          borderRadius: BorderRadius.circular(8),
                          border: Border.all(color: const Color(0xFF263346)),
                        ),
                        child: Row(
                          children: [
                            Checkbox(
                              value: item.visible,
                              visualDensity: VisualDensity.compact,
                              onChanged: (v) {
                                setLocal(() {
                                  working[i] = item.copyWith(visible: v ?? true);
                                });
                              },
                            ),
                            Expanded(
                              child: Column(
                                crossAxisAlignment: CrossAxisAlignment.start,
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  Text(
                                    item.label,
                                    style: const TextStyle(fontSize: 12.5, fontFamily: 'monospace'),
                                    overflow: TextOverflow.ellipsis,
                                  ),
                                  if (formatShortcutCodes(item.codes) != item.label)
                                    Text(
                                      formatShortcutCodes(item.codes),
                                      style: const TextStyle(
                                        fontSize: 10.5,
                                        fontFamily: 'monospace',
                                        color: Color(0xFFA1A1AA),
                                      ),
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                ],
                              ),
                            ),
                            IconButton(
                              visualDensity: VisualDensity.compact,
                              iconSize: 18,
                              onPressed: i == 0
                                  ? null
                                  : () {
                                      setLocal(() {
                                        final moved = working.removeAt(i);
                                        working.insert(i - 1, moved);
                                      });
                                    },
                              icon: const Icon(Icons.arrow_upward_rounded),
                            ),
                            IconButton(
                              visualDensity: VisualDensity.compact,
                              iconSize: 18,
                              onPressed: i == working.length - 1
                                  ? null
                                  : () {
                                      setLocal(() {
                                        final moved = working.removeAt(i);
                                        working.insert(i + 1, moved);
                                      });
                                    },
                              icon: const Icon(Icons.arrow_downward_rounded),
                            ),
                            if (item.id.startsWith('custom_'))
                              IconButton(
                                visualDensity: VisualDensity.compact,
                                iconSize: 18,
                                onPressed: () {
                                  setLocal(() => working.removeAt(i));
                                },
                                icon: const Icon(Icons.delete_outline_rounded, color: Color(0xFFF87171)),
                              ),
                          ],
                        ),
                      );
                    }),
                    const SizedBox(height: 10),
                    const Text(
                      '新增自定义快捷键（支持单按修饰键，或最多 2 修饰键 + 1 主键）',
                      style: TextStyle(fontSize: 11.5, color: Color(0xFFA1A1AA)),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      previewText,
                      style: TextStyle(
                        fontSize: 11.5,
                        fontFamily: 'monospace',
                        color: previewCodes.isEmpty
                            ? const Color(0xFFA1A1AA)
                            : const Color(0xFF6BA3FF),
                      ),
                    ),
                    const SizedBox(height: 6),
                    Wrap(
                      spacing: 6,
                      runSpacing: 4,
                      children: _shortcutModifiers.map((m) {
                        final on = selectedMods.contains(m.$1);
                        return FilterChip(
                          label: Text(m.$2, style: const TextStyle(fontSize: 11.5)),
                          selected: on,
                          visualDensity: VisualDensity.compact,
                          onSelected: (v) {
                            setLocal(() {
                              if (v) {
                                if (selectedMods.length < 2) selectedMods.add(m.$1);
                              } else {
                                selectedMods.remove(m.$1);
                              }
                            });
                          },
                        );
                      }).toList(),
                    ),
                    const SizedBox(height: 6),
                    Row(
                      children: [
                        DropdownButton<String>(
                          value: selectedKey,
                          dropdownColor: const Color(0xFF141D2B),
                          items: _shortcutPrimaryKeys
                              .map((k) => DropdownMenuItem(value: k.$1, child: Text(k.$2)))
                              .toList(),
                          onChanged: (v) {
                            if (v != null) setLocal(() => selectedKey = v);
                          },
                        ),
                        const SizedBox(width: 8),
                        Expanded(
                          child: TextField(
                            controller: labelCtrl,
                            decoration: const InputDecoration(
                              hintText: '可选别名（留空自动命名）',
                              isDense: true,
                              border: OutlineInputBorder(),
                              contentPadding: EdgeInsets.symmetric(horizontal: 8, vertical: 8),
                            ),
                          ),
                        ),
                        const SizedBox(width: 6),
                        FilledButton.tonal(
                          onPressed: previewCodes.isEmpty ? null : addCustom,
                          child: const Text('添加'),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(),
                child: const Text('取消'),
              ),
              FilledButton(
                onPressed: () => Navigator.of(ctx).pop(working),
                child: const Text('保存'),
              ),
            ],
          );
        },
      ),
    );
  } finally {
    labelCtrl.dispose();
  }
}

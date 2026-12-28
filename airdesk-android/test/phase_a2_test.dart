// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:airdesk_app/models/airdesk_models.dart';
import 'package:airdesk_app/services/storage_service.dart';
import 'package:airdesk_app/widgets/stage/stage_shortcut_bar.dart';
import 'package:airdesk_app/widgets/stage/stage_video_layer.dart';

void main() {
  group('A2.1 & A2.3 StorageService defaults and persistence', () {
    test('persists split touchpad, left-handed, shortcut bar, and stream orientation', () async {
      SharedPreferences.setMockInitialValues({});
      final storage = StorageService();

      expect(await storage.getTouchpadSplitLayout(), isTrue);
      expect(await storage.getTouchpadLeftHanded(), isFalse);
      expect(await storage.getShowShortcutBar(), isTrue);
      expect(await storage.getStreamOrientation(), 'landscape');

      await storage.setTouchpadSplitLayout(false);
      await storage.setTouchpadLeftHanded(true);
      await storage.setShowShortcutBar(false);
      await storage.setStreamOrientation('portrait');

      expect(await storage.getTouchpadSplitLayout(), isFalse);
      expect(await storage.getTouchpadLeftHanded(), isTrue);
      expect(await storage.getShowShortcutBar(), isFalse);
      expect(await storage.getStreamOrientation(), 'portrait');

      await storage.setStreamOrientation('auto');
      expect(await storage.getStreamOrientation(), 'auto');

      await storage.setStreamOrientation('landscape');
      expect(await storage.getStreamOrientation(), 'landscape');

      // Invalid orientation falls back safely to landscape (default sensor landscape)
      await storage.setStreamOrientation('upside_down');
      expect(await storage.getStreamOrientation(), 'landscape');
    });

    test('falls back to landscape when persisted stream orientation is corrupted', () async {
      SharedPreferences.setMockInitialValues({
        'airdesk_stream_orientation_v1': 'broken',
      });
      final storage = StorageService();
      expect(await storage.getStreamOrientation(), 'landscape');
    });
  });

  group('A2.2 StageShortcutBar serialization', () {
    test('buildCustomShortcutItem supports standalone Win modifier without forcing KeyA', () {
      final winOnly = buildCustomShortcutItem(
        modifiers: {'MetaLeft'},
        primaryKey: '',
        customLabel: '',
        id: 'custom_win',
      );
      expect(winOnly, isNotNull);
      expect(winOnly!.label, 'Win');
      expect(winOnly.codes, ['MetaLeft']);

      final empty = buildCustomShortcutItem(
        modifiers: {},
        primaryKey: '',
        customLabel: 'Win',
        id: 'custom_empty',
      );
      expect(empty, isNull);

      final combo = buildCustomShortcutItem(
        modifiers: {'ControlLeft', 'ShiftLeft'},
        primaryKey: 'Escape',
        customLabel: '任务管理器',
        id: 'custom_tm',
      );
      expect(combo, isNotNull);
      expect(combo!.label, '任务管理器');
      expect(combo.codes, ['ControlLeft', 'ShiftLeft', 'Escape']);
      expect(formatShortcutCodes(combo.codes), 'Ctrl+Shift+Esc');
    });
    test('defaults to 9 built-in shortcuts and round-trips custom combos cleanly', () {
      expect(defaultShortcutBarItems.length, 9);
      expect(decodeShortcutItemsJson(null), equals(defaultShortcutBarItems));
      expect(decodeShortcutItemsJson('not-json'), equals(defaultShortcutBarItems));
      expect(decodeShortcutItemsJson('[]'), equals(defaultShortcutBarItems));

      final customList = [
        defaultShortcutBarItems.first.copyWith(visible: false),
        const ShortcutBarItem(
          id: 'custom_1',
          label: 'Ctrl+Shift+Esc',
          codes: ['ControlLeft', 'ShiftLeft', 'Escape'],
          visible: true,
        ),
      ];
      final encoded = encodeShortcutItemsJson(customList);
      final decoded = decodeShortcutItemsJson(encoded);
      expect(decoded, equals(customList));
      expect(decoded.first.visible, isFalse);
      expect(decoded.last.codes, ['ControlLeft', 'ShiftLeft', 'Escape']);
    });
  });

  group('A2.3 Portrait aspect guardrail & keyboard cursor avoidance', () {
    test('portrait stage forces aspect-preserving contain even with adaptiveFill fillRatio=1.0', () {
      const portraitStage = Size(400, 860);
      const video16x9 = Size(1920, 1080);

      final rect = computeStageVideoRectPure(
        stageSize: portraitStage,
        videoSize: video16x9,
        scaleMode: ViewScaleMode.adaptiveFill,
        fillRatio: 1.0,
      );
      expect(rect.width, closeTo(400.0, 0.01));
      expect(rect.height, closeTo(400.0 * 1080 / 1920, 0.01));
      expect(rect.width / rect.height, closeTo(16 / 9, 0.001));
      expect(rect.left, closeTo(0.0, 0.01));
      expect(rect.top, closeTo((860.0 - rect.height) / 2, 0.01));
    });

    test('landscape stage still applies adaptiveFill fillRatio interpolation', () {
      const landscapeStage = Size(900, 400);
      const video16x9 = Size(1920, 1080);

      final containRect = computeStageVideoRectPure(
        stageSize: landscapeStage,
        videoSize: video16x9,
        scaleMode: ViewScaleMode.adaptiveFill,
        fillRatio: 0.0,
      );
      final fullRect = computeStageVideoRectPure(
        stageSize: landscapeStage,
        videoSize: video16x9,
        scaleMode: ViewScaleMode.adaptiveFill,
        fillRatio: 1.0,
      );
      expect(containRect.width, closeTo(400 * 16 / 9, 0.1));
      expect(fullRect.width, closeTo(900.0, 0.01));
      expect(fullRect.height, closeTo(400.0, 0.01));
    });

    test('computePortraitKeyboardPanOffsetY shifts occluded cursor to visible center and clamps', () {
      // Portrait 400x800, 16:9 video centered at top=287.5, height=225 (bottom=512.5)
      const videoRect = Rect.fromLTWH(0, 287.5, 400, 225);

      // Keyboard closed (<= 80) -> no shift
      expect(
        computePortraitKeyboardPanOffsetY(
          stageHeight: 800,
          keyboardHeight: 0,
          videoRect: videoRect,
          cursorNormY: 0.9,
        ),
        0.0,
      );

      // Keyboard 320 -> visibleHeight = 480, threshold = 480 - 48 = 432
      // Cursor at normY = 0.2 -> screenY = 287.5 + 45 = 332.5 <= 432 -> no shift
      expect(
        computePortraitKeyboardPanOffsetY(
          stageHeight: 800,
          keyboardHeight: 320,
          videoRect: videoRect,
          cursorNormY: 0.2,
        ),
        0.0,
      );

      // Cursor at normY = 0.9 -> screenY = 287.5 + 202.5 = 490 > 432
      // Target center = visibleHeight * 0.5 = 240 -> desired shift = 490 - 240 = 250 (<= 320)
      expect(
        computePortraitKeyboardPanOffsetY(
          stageHeight: 800,
          keyboardHeight: 320,
          videoRect: videoRect,
          cursorNormY: 0.9,
        ),
        closeTo(250.0, 0.01),
      );

      // Extreme low cursor clamped to keyboardHeight
      expect(
        computePortraitKeyboardPanOffsetY(
          stageHeight: 800,
          keyboardHeight: 200,
          videoRect: const Rect.fromLTWH(0, 300, 400, 500),
          cursorNormY: 1.0,
        ),
        closeTo(200.0, 0.01),
      );
    });
  });
}

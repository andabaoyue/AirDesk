import 'dart:async';
import 'package:flutter/services.dart';
import '../models/airdesk_models.dart';

class NativeInputEvent {
  final String kind; // 'k:down' | 'k:up' | 'm:btn' | 'm:rel' | 'm:whl'
  final String? code;
  final String? button;
  final String? state;
  final double? dx;
  final double? dy;

  const NativeInputEvent({
    required this.kind,
    this.code,
    this.button,
    this.state,
    this.dx,
    this.dy,
  });

  factory NativeInputEvent.fromMap(Map<dynamic, dynamic> m) {
    return NativeInputEvent(
      kind: (m['t'] ?? '').toString(),
      code: m['code']?.toString(),
      button: m['button']?.toString(),
      state: m['state']?.toString(),
      dx: (m['dx'] as num?)?.toDouble(),
      dy: (m['dy'] as num?)?.toDouble(),
    );
  }
}

class PickedLocalFile {
  final String path;
  final String name;
  final int size;
  final String mime;

  const PickedLocalFile({
    required this.path,
    required this.name,
    required this.size,
    required this.mime,
  });
}

class NativeBridge {
  static const _method = MethodChannel('dev.airdesk.app/native');
  static const _events = EventChannel('dev.airdesk.app/input_events');
  static const _intentEvents = EventChannel('dev.airdesk.app/app_intents');
  static const _mobileAgentEvents = EventChannel('dev.airdesk.app/mobile_agent_events');

  static Stream<NativeInputEvent>? _cachedStream;
  static Stream<Map<String, dynamic>>? _cachedIntentStream;
  static Stream<Map<String, dynamic>>? _cachedMobileAgentStream;

  static Stream<NativeInputEvent> get hardwareInputEvents {
    _cachedStream ??= _events
        .receiveBroadcastStream()
        .where((e) => e is Map)
        .map((e) => NativeInputEvent.fromMap(e as Map<dynamic, dynamic>));
    return _cachedStream!;
  }

  static Stream<Map<String, dynamic>> get appIntents {
    _cachedIntentStream ??= _intentEvents
        .receiveBroadcastStream()
        .where((e) => e is Map)
        .map((e) => Map<String, dynamic>.from(e as Map<dynamic, dynamic>));
    return _cachedIntentStream!;
  }

  static Future<Map<String, dynamic>?> consumePendingAppIntent() async {
    try {
      final raw = await _method.invokeMethod<dynamic>('consumePendingAppIntent');
      if (raw is Map) {
        return Map<String, dynamic>.from(raw);
      }
    } catch (_) {}
    return null;
  }

  static Future<String> getDeviceModelName() async {
    try {
      final res = await _method.invokeMethod<String>('getDeviceModel');
      if (res != null && res.trim().isNotEmpty) return res.trim();
    } catch (_) {}
    return 'Android 设备';
  }

  static Future<void> enterStreamFullscreen({String orientation = 'landscape'}) async {
    try {
      await _method.invokeMethod('enterStreamFullscreen', {'orientation': orientation});
    } catch (_) {}
  }

  static Future<void> setStreamOrientation(String orientation) async {
    try {
      await _method.invokeMethod('setStreamOrientation', {'orientation': orientation});
    } catch (_) {}
  }

  static Future<void> exitStreamFullscreen() async {
    try {
      await _method.invokeMethod('exitStreamFullscreen');
    } catch (_) {}
  }

  static Future<void> setLowLatencyLocks(bool enabled) async {
    try {
      await _method.invokeMethod('setLowLatencyLocks', {'enabled': enabled});
    } catch (_) {}
  }

  static Future<void> ensureMediaAudioMode() async {
    try {
      await _method.invokeMethod('ensureMediaAudioMode');
    } catch (_) {}
  }

  static Future<void> setCaptureExternalInput(bool enabled) async {
    try {
      await _method.invokeMethod('setCaptureExternalInput', {'enabled': enabled});
    } catch (_) {}
  }

  static Future<void> setPointerCapture(bool enabled) async {
    try {
      await _method.invokeMethod('setPointerCapture', {'enabled': enabled});
    } catch (_) {}
  }

  static Future<bool> enterPipMode({int width = 16, int height = 9}) async {
    try {
      final ok = await _method.invokeMethod<bool>('enterPipMode', {
        'width': width,
        'height': height,
      });
      return ok ?? false;
    } catch (_) {
      return false;
    }
  }

  static Future<bool> isIgnoringBatteryOptimizations() async {
    try {
      final ok = await _method.invokeMethod<bool>('isIgnoringBatteryOptimizations');
      return ok ?? false;
    } catch (_) {
      return false;
    }
  }

  static Future<void> requestIgnoreBatteryOptimizations() async {
    try {
      await _method.invokeMethod('requestIgnoreBatteryOptimizations');
    } catch (_) {}
  }

  static Future<void> setAllowOverlayTun(bool enabled) async {
    try {
      await _method.invokeMethod('setAllowOverlayTun', {'enabled': enabled});
    } catch (_) {}
  }

  static Future<void> setLanOnlyNetFilter(bool enabled) async {
    try {
      await _method.invokeMethod('setLanOnlyNetFilter', {'enabled': enabled});
    } catch (_) {}
  }

  static Future<void> setNetworkFilterMode({required bool dropTailscaleTunForTurn}) async {
    try {
      await _method.invokeMethod('setNetworkFilterMode', {
        'dropTailscaleTunForTurn': dropTailscaleTunForTurn,
      });
    } catch (_) {}
  }

  static Future<VideoDecoderCapabilities> getVideoDecoderCapabilities() async {
    try {
      final raw = await _method.invokeMethod<dynamic>('getVideoDecoderCapabilities');
      if (raw is Map) {
        return VideoDecoderCapabilities.fromMap(raw);
      }
    } catch (_) {}
    return const VideoDecoderCapabilities();
  }

  static Future<bool> isOnCellularNetwork() async {
    try {
      final res = await _method.invokeMethod<bool>('isOnCellularNetwork');
      return res == true;
    } catch (_) {
      return false;
    }
  }

  static Future<({bool ok, String reason, String error, List<String> targets})> sendWakeOnLan(
    String macAddress, {
    int port = 9,
  }) async {
    try {
      final raw = await _method.invokeMethod<dynamic>('sendWakeOnLan', {
        'macAddress': macAddress,
        'port': port,
      });
      if (raw is Map) {
        final targetsRaw = raw['targets'];
        final targets = targetsRaw is List
            ? targetsRaw.map((e) => e.toString()).toList()
            : <String>[];
        return (
          ok: raw['ok'] == true,
          reason: (raw['reason'] ?? '').toString(),
          error: (raw['error'] ?? '').toString(),
          targets: targets,
        );
      }
    } catch (e) {
      return (ok: false, reason: 'exception', error: e.toString(), targets: <String>[]);
    }
    return (ok: false, reason: 'unknown', error: '发送唤醒包失败', targets: <String>[]);
  }

  static Future<bool> writeClipboardImagePng(Uint8List pngBytes) async {
    try {
      final raw = await _method.invokeMethod<dynamic>('writeClipboardImagePng', {
        'bytes': pngBytes,
      });
      return raw is Map && raw['ok'] == true;
    } catch (_) {
      return false;
    }
  }

  static Future<Uint8List?> readClipboardImagePng() async {
    try {
      final raw = await _method.invokeMethod<dynamic>('readClipboardImagePng');
      if (raw is Uint8List && raw.isNotEmpty) return raw;
    } catch (_) {}
    return null;
  }

  static Future<void> clearClipboardImageCache() async {
    try {
      await _method.invokeMethod('clearClipboardImageCache');
    } catch (_) {}
  }

  static Future<Uint8List?> pickImageForClipboard() async {
    try {
      final raw = await _method.invokeMethod<dynamic>('pickImageForClipboard');
      if (raw is Uint8List && raw.isNotEmpty) return raw;
    } catch (_) {}
    return null;
  }

  static Future<({bool hasTailscale, String? tailscaleIp, List<String> overlayIps})>
      getOverlayNetworkInfo() async {
    try {
      final raw = await _method.invokeMethod<dynamic>('getOverlayNetworkInfo');
      if (raw is Map) {
        final tsIp = raw['tailscaleIp']?.toString();
        final ipsRaw = raw['overlayIps'];
        final ips = ipsRaw is List
            ? ipsRaw.map((e) => e.toString()).where((s) => s.isNotEmpty).toList()
            : <String>[];
        return (
          hasTailscale: raw['hasTailscale'] == true,
          tailscaleIp: (tsIp != null && tsIp.isNotEmpty) ? tsIp : null,
          overlayIps: ips,
        );
      }
    } catch (_) {}
    return (hasTailscale: false, tailscaleIp: null, overlayIps: <String>[]);
  }

  static Future<PickedLocalFile?> pickFileForTransfer() async {
    try {
      final raw = await _method.invokeMethod<dynamic>('pickFileForTransfer');
      if (raw is Map) {
        final path = (raw['path'] ?? '').toString();
        final name = (raw['name'] ?? '').toString();
        final size = (raw['size'] as num?)?.toInt() ?? 0;
        final mime = (raw['mime'] ?? 'application/octet-stream').toString();
        if (path.isNotEmpty && name.isNotEmpty) {
          return PickedLocalFile(path: path, name: name, size: size, mime: mime);
        }
      }
    } catch (_) {}
    return null;
  }

  static Future<({bool ok, String savedName, String displayPath, String? error})>
      saveFileToDownloads({
    required String tempPath,
    required String fileName,
    String mimeType = 'application/octet-stream',
  }) async {
    try {
      final raw = await _method.invokeMethod<dynamic>('saveFileToDownloads', {
        'tempPath': tempPath,
        'fileName': fileName,
        'mimeType': mimeType,
      });
      if (raw is Map) {
        return (
          ok: raw['ok'] == true,
          savedName: (raw['savedName'] ?? fileName).toString(),
          displayPath: (raw['displayPath'] ?? '').toString(),
          error: raw['error']?.toString(),
        );
      }
    } catch (e) {
      return (ok: false, savedName: fileName, displayPath: '', error: e.toString());
    }
    return (ok: false, savedName: fileName, displayPath: '', error: 'Unknown save error');
  }

  static const BasicMessageChannel<ByteData?> _machVideoFramesChannel =
      BasicMessageChannel<ByteData?>('dev.airdesk.app/mach_video_frames', BinaryCodec());

  static Future<int?> machDecoderStart({
    required String codec,
    required int width,
    required int height,
  }) async {
    try {
      final id = await _method.invokeMethod<dynamic>('machDecoderStart', {
        'codec': codec,
        'width': width,
        'height': height,
      });
      return (id as num?)?.toInt();
    } catch (_) {
      return null;
    }
  }

  static Future<void> machDecoderStop() async {
    try {
      await _method.invokeMethod<void>('machDecoderStop');
    } catch (_) {}
  }

  static Future<void> machDecoderFlush() async {
    try {
      await _method.invokeMethod<void>('machDecoderFlush');
    } catch (_) {}
  }

  static Future<Map<String, dynamic>> machDecoderGetStats() async {
    try {
      final raw = await _method.invokeMethod<dynamic>('machDecoderGetStats');
      if (raw is Map) return Map<String, dynamic>.from(raw);
    } catch (_) {}
    return const {};
  }

  static Future<void> sendMachVideoFrame(Uint8List envelope) async {
    try {
      final bd = ByteData.sublistView(envelope);
      await _machVideoFramesChannel.send(bd);
    } catch (_) {}
  }

  static Future<String?> scanQrCode() async {
    try {
      final raw = await _method.invokeMethod<String>('scanQrCode');
      if (raw != null && raw.trim().isNotEmpty) {
        return raw.trim();
      }
    } catch (_) {}
    return null;
  }

  // --- v0.33.0: Reverse Mobile MCP Native Bridge ---

  static Stream<Map<String, dynamic>> get mobileAgentEvents {
    _cachedMobileAgentStream ??= _mobileAgentEvents
        .receiveBroadcastStream()
        .where((e) => e is Map)
        .map((e) => Map<String, dynamic>.from(e as Map<dynamic, dynamic>));
    return _cachedMobileAgentStream!;
  }

  static Future<Map<String, dynamic>> mobileAgentGetCapabilities() async {
    try {
      final raw = await _method.invokeMethod<dynamic>('mobileAgentGetCapabilities');
      if (raw is Map) {
        return Map<String, dynamic>.from(raw);
      }
    } catch (_) {}
    return const {
      'appSandbox': true,
      'accessibility': false,
      'screenCapture': false,
      'overlayPermission': false,
      'notificationsEnabled': true,
      'shizuku': false,
    };
  }

  static Future<Map<String, dynamic>> mobileAgentExecuteTool(
    String tool,
    Map<String, dynamic> args,
  ) async {
    try {
      final raw = await _method.invokeMethod<dynamic>('mobileAgentExecuteTool', {
        'tool': tool,
        'args': args,
      });
      if (raw is Map) {
        return Map<String, dynamic>.from(raw);
      }
      return {'ok': false, 'code': 'INVALID_NATIVE_REPLY', 'error': 'Empty native result'};
    } on PlatformException catch (e) {
      return {
        'ok': false,
        'code': e.code.isNotEmpty ? e.code : 'NATIVE_ERROR',
        'error': e.message ?? e.toString(),
      };
    } catch (e) {
      return {'ok': false, 'code': 'NATIVE_ERROR', 'error': e.toString()};
    }
  }

  static Future<void> mobileAgentOpenAccessibilitySettings() async {
    try {
      await _method.invokeMethod<void>('mobileAgentOpenAccessibilitySettings');
    } catch (_) {}
  }

  static Future<void> mobileAgentOpenOverlaySettings() async {
    try {
      await _method.invokeMethod<void>('mobileAgentOpenOverlaySettings');
    } catch (_) {}
  }

  static Future<bool> mobileAgentRequestNotificationPermission() async {
    try {
      final ok = await _method.invokeMethod<bool>('mobileAgentRequestNotificationPermission');
      return ok == true;
    } catch (_) {
      return false;
    }
  }

  static Future<void> mobileAgentOpenNotificationSettings() async {
    try {
      await _method.invokeMethod<void>('mobileAgentOpenNotificationSettings');
    } catch (_) {}
  }

  static Future<void> mobileAgentOpenAppDetailsSettings() async {
    try {
      await _method.invokeMethod<void>('mobileAgentOpenAppDetailsSettings');
    } catch (_) {}
  }

  static Future<void> mobileAgentSetInAppApprovalHostActive(bool active) async {
    try {
      await _method.invokeMethod<void>('mobileAgentSetInAppApprovalHostActive', {
        'active': active,
      });
    } catch (_) {}
  }

  static Future<bool> mobileAgentRequestMediaProjection() async {
    try {
      final ok = await _method.invokeMethod<bool>('mobileAgentRequestMediaProjection');
      return ok == true;
    } catch (_) {
      return false;
    }
  }

  static Future<void> mobileAgentSetForegroundService({
    required bool active,
    String statusText = '',
  }) async {
    try {
      await _method.invokeMethod<void>('mobileAgentSetForegroundService', {
        'active': active,
        'statusText': statusText,
      });
    } catch (_) {}
  }

  static Future<void> mobileAgentShowConfirmPrompt({
    required String confirmId,
    required String tool,
    required String summary,
    required String detail,
    required int timeoutMs,
  }) async {
    try {
      await _method.invokeMethod<void>('mobileAgentShowConfirmPrompt', {
        'confirmId': confirmId,
        'tool': tool,
        'summary': summary,
        'detail': detail,
        'timeoutMs': timeoutMs,
      });
    } catch (_) {}
  }

  static Future<void> mobileAgentDismissConfirmPrompt(String confirmId) async {
    try {
      await _method.invokeMethod<void>('mobileAgentDismissConfirmPrompt', {
        'confirmId': confirmId,
      });
    } catch (_) {}
  }

  static Future<void> mobileAgentSetFloatingPill({
    required bool visible,
    required String statusText,
    required bool paused,
  }) async {
    try {
      await _method.invokeMethod<void>('mobileAgentSetFloatingPill', {
        'visible': visible,
        'statusText': statusText,
        'paused': paused,
      });
    } catch (_) {}
  }
}
